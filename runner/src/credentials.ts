// Secrets have one home: this runner's private credentials file. Snapshots are ephemeral and
// never part of session prefs, summaries, or the protocol. Retired keys remain redacted in memory
// until exit: an old process may still finish its turn after a credential changes.
import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AZURE_DEFAULT_KEY, AZURE_MAX_DEPLOYMENTS, AZURE_NAME, azureEndpoint, isAccountSource, isAzureWireApi, type AzureDeployment, type AzureKeySlot, type AzureWireApi, type BedrockModel, type BedrockSettings, type BillingSource, type CredentialSource, type CredentialStatus } from "../../shared/credentials";
import { validRates, type TokenRates } from "../../shared/costs";
import { AZURE_RATES_DATE, AZURE_SOL_RATES_DATE, azureModelId, isAzureType, type AzurePricing } from "../../shared/azureRates";
import { modelIdProblem } from "../../shared/labels";
import { AZURE_ANTHROPIC_BLOCKED, azureBlockReason, azureBlocksAnthropic } from "../../shared/azurePolicy";
import { CONFIG_DIR } from "./config";

export const DATA_DIR = process.env.TETHER_DATA_DIR || CONFIG_DIR;
export interface CredentialSnapshot {
  claudeAccount?: {
    configDir: string; accountId: string; email: string; organization: string;
    /** what the terminal launcher checks the account against; else `.tether-account.json` in configDir */
    identityFile?: string;
    /** a cswap account: cswap refreshes its profile before each start */
    prepare?: () => Promise<void>;
  };
  rates?: TokenRates;
  bedrock?: BedrockSettings;
  source: BillingSource;
  revision: string;
  key?: string;
  file?: string;
  endpoint?: string;
  /** Azure: the session's deployment, which is the model its requests name */
  deployment?: string;
  /** Azure: how the deployment's requests are priced */
  pricing?: AzurePricing;
  /** Azure: which named key the deployment uses (`"default"`, the primary key) */
  keyId?: string;
  /** Azure: the deployment's wire API */
  api?: AzureWireApi;
  /** Azure: whether Anthropic models are refused (Settings, Azure); on unless turned off */
  blockAnthropic?: boolean;
  /** Codex, observed: its private host is from before the Anthropic guard, so it's replaced at the next send */
  staleHost?: boolean;
}
interface Secret { key: string; revision: string }
interface NamedSecret extends Secret { name: string }
/** Public metadata, kept apart from Azure's key, so either can be set or changed first. `blockAnthropic`: absent is on. */
export interface AzureSettings { endpoint?: string; deployments: AzureDeployment[]; blockAnthropic?: boolean }
export const AZURE_MAX_KEYS = 20;
const AZURE_KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_KEY_NAME = "Default";
/** A key's name: public metadata, shown in Settings and in errors. */
function keyName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Enter a key name of up to 64 characters.");
  if (looksLikeKey(name)) throw new Error("A key name must not contain a key.");
  return name;
}
/**
 * One slot per key, and Azure's settings. Version 2 kept Azure's endpoint, one deployment and its
 * rates in the key's slot; version 1 had one `codex` slot. Both still read, and the next change
 * writes version 3.
 */
interface Saved {
  version: 3; anthropic?: Secret; openai?: Secret; azure?: Secret; azureSettings?: AzureSettings; bedrock?: Secret; bedrockSettings?: BedrockSettings;
  /** the primary Azure key's name, kept when its secret is unset; absent, "Default" */
  azureKeyName?: string;
  /** Azure keys beyond the primary one, by id; a deployment names the one it uses (`keyId`) */
  azureKeys?: Record<string, NamedSecret>;
}
const secrets = new Set<string>();
/** A secret kept elsewhere (a module's own file): redacted from every op answer and log from now on. */
export function registerSecret(key: string) {
  if (key.length >= 8) secrets.add(key);
}
export function redact(text: string): string {
  for (const key of secrets) text = text.replaceAll(key, "[redacted]");
  return text;
}
export function redactValue<T>(value: T): T {
  if (!secrets.size) return value;
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactValue) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)])) as T;
  return value;
}

/** Terminal output can split a secret across any two PTY reads. Keep an ambiguous suffix until
 * the next bytes arrive, and redact before base64 encoding. Original non-secret bytes survive. */
export class SecretStream {
  private pending = Buffer.alloc(0);
  write(bytes: Uint8Array): Uint8Array {
    if (!secrets.size && !this.pending.length) return bytes;
    let data = Buffer.concat([this.pending, bytes]);
    for (const key of secrets) {
      const secret = Buffer.from(key);
      let at = data.indexOf(secret);
      while (at >= 0) {
        data = Buffer.concat([data.subarray(0, at), Buffer.from("[redacted]"), data.subarray(at + secret.length)]);
        at = data.indexOf(secret, at + 10);
      }
    }
    let keep = 0;
    for (const key of secrets) {
      const secret = Buffer.from(key);
      for (let n = Math.min(secret.length - 1, data.length); n > keep; n--) {
        if (data.subarray(data.length - n).equals(secret.subarray(0, n))) { keep = n; break; }
      }
    }
    this.pending = Buffer.from(data.subarray(data.length - keep));
    return data.subarray(0, data.length - keep);
  }
}
const validSource = (v: unknown): v is CredentialSource => v === "anthropic" || v === "openai" || v === "azure" || v === "bedrock";
const validSecret = (v: any) => v && typeof v.key === "string" && v.key.length >= 16 && v.key.length <= 8192 && !/\s|[\x00-\x1f\x7f]/.test(v.key) && typeof v.revision === "string" && v.revision.length > 0;

/** The slots of a file in any shape, and Azure's settings as they were. Anything else is refused: sending stays disabled. */
function readSlots(saved: any): { anthropic?: any; openai?: any; azure?: any; settings?: any; bedrock?: any; bedrockSettings?: any; azureKeyName?: any; azureKeys?: any } {
  if (saved?.version === 3) return { anthropic: saved.anthropic, openai: saved.openai, azure: saved.azure, settings: saved.azureSettings, bedrock: saved.bedrock, bedrockSettings: saved.bedrockSettings, azureKeyName: saved.azureKeyName, azureKeys: saved.azureKeys };
  let azure: any;
  let rest: { anthropic?: any; openai?: any };
  if (saved?.version === 2) { azure = saved.azure; rest = { anthropic: saved.anthropic, openai: saved.openai }; }
  else if (saved?.version === 1) {
    const codex = saved.codex;
    if (codex && codex.source !== "openai" && codex.source !== "azure") throw new Error("invalid credentials");
    azure = codex?.source === "azure" ? codex : undefined;
    rest = { anthropic: saved.anthropic, ...(codex?.source === "openai" ? { openai: codex } : {}) };
  } else throw new Error("invalid credentials");
  // The one deployment that was there becomes a list of one, with its rates. Rates without a
  // deployment priced whatever model was picked; there's no deployment left to keep them for.
  const settings = azure ? { endpoint: azure.endpoint, deployments: azure.deployment === undefined || azure.deployment === "" ? [] : [{ name: azure.deployment, ...(azure.rates !== undefined ? { rates: azure.rates } : {}) }] } : undefined;
  return { ...rest, ...(azure ? { azure: { key: azure.key, revision: azure.revision } } : {}), ...(settings ? { settings } : {}) };
}

const MODEL = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * Azure's settings, checked as from the browser. `endpoint` is a resource name or a URL when
 * `typed`, else (from the file) the endpoint as it was saved. They are public metadata and can
 * enter argv and status, so a key pasted into any of them is refused. Typed settings also name only
 * saved keys (`keyIds`) and, while the block is on, no Anthropic endpoint or model; a file is never
 * refused for those: its rows just can't start (`snapshot`).
 */
function azureSettings(raw: any, knownKeys: Iterable<string>, typed = false, keyIds?: ReadonlySet<string>, saved?: AzureSettings): AzureSettings {
  if (!raw || typeof raw !== "object") throw new Error("Enter valid Azure settings.");
  const endpointOf = (value: unknown, message: string) => {
    if (value === undefined || value === "" || value === null) return undefined;
    const endpoint = typeof value === "string" ? (typed ? azureEndpoint(value) : savedEndpoint(value)) : undefined;
    if (!endpoint) throw new Error(message);
    return endpoint;
  };
  const endpoint = endpointOf(raw.endpoint, "Enter an Azure resource name or HTTPS endpoint.");
  if (raw.blockAnthropic !== undefined && typeof raw.blockAnthropic !== "boolean") throw new Error("Enter valid Azure settings.");
  const block = azureBlocksAnthropic(raw);
  const list = raw.deployments ?? [];
  if (!Array.isArray(list) || list.length > AZURE_MAX_DEPLOYMENTS) throw new Error("Enter valid Azure deployments.");
  const names = new Set<string>();
  const deployments = list.map((d: any): AzureDeployment => {
    const name = typeof d?.name === "string" ? d.name.trim() : "";
    if (!AZURE_NAME.test(name)) throw new Error("Enter a valid deployment name.");
    if (names.has(name)) throw new Error(`Deployment ${name} is listed twice.`);
    names.add(name);
    const model = typeof d?.model === "string" ? d.model.trim() : undefined;
    if (model && !MODEL.test(model)) throw new Error("Enter a valid model id.");
    if (d?.rates !== undefined && d.rates !== null && !validRates(d.rates)) throw new Error("Enter valid USD rates per million tokens.");
    // A row from before types is Global, as the owner's deployments are; its rates, if any, are its Override.
    if (d?.type !== undefined && !isAzureType(d.type)) throw new Error("Enter a valid deployment type.");
    const type = d?.type ?? "global";
    // Responses is the default wire API, and a row from before had it.
    if (d?.api !== undefined && !isAzureWireApi(d.api)) throw new Error(`Deployment ${name}: choose Responses or Chat Completions.`);
    const keyId = d?.keyId === undefined || d.keyId === AZURE_DEFAULT_KEY ? undefined : d.keyId;
    if (keyId !== undefined && (typeof keyId !== "string" || !AZURE_KEY_ID.test(keyId) || (typed && keyIds && !keyIds.has(keyId)))) throw new Error(`Deployment ${name}: choose a saved Azure key.`);
    const own = endpointOf(d?.endpoint, `Deployment ${name}: enter a resource name or HTTPS endpoint.`);
    // A new or changed Anthropic row is refused; one saved before stays (marked in Settings, never
    // started), so turning the block on never makes the owner delete rows first.
    const kept = saved?.deployments.some((x) => x.name === name && (x.model ?? undefined) === model && (x.endpoint ?? saved.endpoint) === (own ?? endpoint));
    if (typed && block && !kept && azureBlockReason({ endpoint: own ?? endpoint, deployment: name, model })) throw new Error(`Deployment ${name}: ${AZURE_ANTHROPIC_BLOCKED}`);
    return { name, ...(model ? { model } : {}), type, ...(d?.rates ? { rates: { input: d.rates.input, output: d.rates.output, cached: d.rates.cached, ...(d.rates.cacheWrite !== undefined ? { cacheWrite: d.rates.cacheWrite } : {}) } } : {}),
      ...(d?.api === "chat" ? { api: "chat" as const } : {}), ...(keyId ? { keyId } : {}), ...(own ? { endpoint: own } : {}) };
  });
  if (typed && block && endpoint !== saved?.endpoint && azureBlockReason({ endpoint })) throw new Error(AZURE_ANTHROPIC_BLOCKED);
  const settings: AzureSettings = { ...(endpoint ? { endpoint } : {}), deployments, ...(typeof raw.blockAnthropic === "boolean" ? { blockAnthropic: raw.blockAnthropic } : {}) };
  if (carriesKey(settings, knownKeys)) throw new Error("Azure settings must not contain a key.");
  // Only new or changed values: a row saved before stays saveable whatever it holds.
  const savedValues = new Set([saved?.endpoint, ...(saved?.deployments ?? []).flatMap((d) => [d.name, d.model, d.endpoint])].filter(Boolean));
  if (typed && [settings.endpoint, ...deployments.flatMap((d) => [d.name, d.model, d.endpoint])].some((v) => v && !savedValues.has(v) && looksLikeKey(v))) throw new Error("Azure settings must not contain a key.");
  return settings;
}
/**
 * Whether public metadata holds something shaped like a key, saved or not: 32 or more hex digits, or
 * 40 or more letters and digits with both in them (Azure's keys are either). Names never are.
 */
export function looksLikeKey(value?: string): boolean {
  if (!value) return false;
  // A fine-tuned model's id ends in `.ft-<32 hex>`: an id, not a key.
  value = value.replace(/\.ft-[0-9a-f]{32}\b/gi, "");
  return /[0-9a-f]{32,}/i.test(value) || (value.match(/[A-Za-z0-9]{40,}/g) ?? []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run));
}
function savedEndpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    return url.href.replace(/\/$/, "");
  } catch { return undefined; }
}
function carriesKey(settings: AzureSettings | undefined, keys: Iterable<string>): boolean {
  if (!settings) return false;
  const tokens = [...keys].map((key) => key.toLowerCase());
  const metadata = [settings.endpoint, ...settings.deployments.flatMap((d) => [d.name, d.model, d.endpoint])].filter((v): v is string => !!v).map((value) => { try { return decodeURIComponent(value).toLowerCase(); } catch { return value.toLowerCase(); } });
  return metadata.some((value) => tokens.some((token) => value.includes(token)));
}
/** What makes an Azure process current, besides its key: a change restarts an idle session's process. */
const settingsDigest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

function cleanBedrock(input: BedrockSettings, knownKeys: Iterable<string>): BedrockSettings {
  if (!input || typeof input.region !== "string" || !/^[a-z]{2}(?:-[a-z]+){1,3}-[1-9]$/.test(input.region)) throw new Error("Enter a valid AWS region.");
  if (input.auth !== "key" && input.auth !== "profile") throw new Error("Choose Bedrock API key or AWS profile authentication.");
  const profile = input.auth === "profile" ? input.profile : undefined;
  if (input.auth === "profile" && (typeof profile !== "string" || !/^[A-Za-z0-9_.@+-]{1,128}$/.test(profile))) throw new Error("Enter the name of an AWS profile on the runner.");
  const dailyLimitUsd = input.dailyLimitUsd;
  if (dailyLimitUsd !== undefined && (typeof dailyLimitUsd !== "number" || !Number.isFinite(dailyLimitUsd) || dailyLimitUsd <= 0)) throw new Error("Enter a positive daily limit in USD.");
  if (!Array.isArray(input.models) || input.models.length > 50) throw new Error("Enter up to 50 Bedrock models.");
  const keys = [...knownKeys].map((key) => key.toLowerCase());
  const containsKey = (value: string | undefined) => value && keys.some((key) => value.toLowerCase().includes(key));
  if (containsKey(profile) || containsKey(input.region)) throw new Error("Bedrock settings must not contain a key.");
  const seen = new Set<string>();
  const models = input.models.map((model): BedrockModel => {
    if (!model || (model.harness !== "claude" && model.harness !== "codex" && model.harness !== "opencode") || modelIdProblem(model.id) || model.id === "default" || (model.alias !== undefined && modelIdProblem(model.alias))) throw new Error("Enter a valid Bedrock model ID or inference profile.");
    if (containsKey(model.id) || containsKey(model.alias)) throw new Error("Bedrock settings must not contain a key.");
    if (seen.has(`${model.harness}:${model.id}`)) throw new Error("A Bedrock model is listed twice for the same harness.");
    seen.add(`${model.harness}:${model.id}`);
    const rates = model.rates;
    const cacheWriteLong = model.cacheWriteLong;
    if ((rates !== undefined && !validRates(rates)) || (cacheWriteLong !== undefined && (rates?.cacheWrite === undefined || !Number.isFinite(cacheWriteLong) || cacheWriteLong < 0))) throw new Error("Enter valid USD rates per million tokens.");
    return { id: model.id, harness: model.harness, ...(model.alias ? { alias: model.alias } : {}),
      ...(rates ? { rates: { input: rates.input, output: rates.output, cached: rates.cached, ...(rates.cacheWrite !== undefined ? { cacheWrite: rates.cacheWrite } : {}) } } : {}),
      ...(cacheWriteLong !== undefined ? { cacheWriteLong } : {}) };
  });
  return { region: input.region, auth: input.auth, ...(profile ? { profile } : {}), models, ...(dailyLimitUsd !== undefined ? { dailyLimitUsd } : {}) };
}

/** Named Azure keys from the file (or a copy): every one valid, or none is read. */
function readAzureKeys(raw: unknown): Record<string, NamedSecret> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid credentials");
  const entries = Object.entries(raw as Record<string, any>);
  if (entries.length >= AZURE_MAX_KEYS) throw new Error("invalid credentials");
  const names = new Set<string>();
  const out: Record<string, NamedSecret> = {};
  for (const [id, s] of entries) {
    if (!AZURE_KEY_ID.test(id) || !validSecret(s)) throw new Error("invalid credentials");
    const name = keyName(s.name);
    if (names.has(name.toLowerCase())) throw new Error("invalid credentials");
    names.add(name.toLowerCase());
    out[id] = { name, key: s.key, revision: s.revision };
  }
  return entries.length ? out : undefined;
}

export class CredentialStore {
  static current?: CredentialStore;
  private saved: Saved = { version: 3 };
  constructor(readonly file = join(DATA_DIR, "credentials.json")) {
    let fd: number | undefined;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new Error("private file required");
      const saved = JSON.parse(readFileSync(fd, "utf8"));
      const slots = readSlots(saved);
      const named = readAzureKeys(slots.azureKeys);
      const loaded = [slots.anthropic, slots.openai, slots.azure, slots.bedrock, ...Object.values(named ?? {})].filter((s) => s !== undefined);
      const azureKeyName = slots.azureKeyName === undefined ? undefined : keyName(slots.azureKeyName);
      if (loaded.some((s) => !validSecret(s))) throw new Error("invalid credentials");
      const loadedKeys = loaded.map((s) => s.key as string);
      if (loaded.some((s) => loadedKeys.some((key) => s.revision.toLowerCase().includes(key.toLowerCase())))) throw new Error("invalid revision");
      // Loaded public metadata must satisfy the same rules as an entry from the browser.
      // Only supported fields enter snapshots/status; arbitrary file properties cannot escape.
      // An older file keeps its revisions, so a private Codex process stays current, and is
      // rewritten by the next change here.
      const settings = slots.settings !== undefined ? azureSettings(slots.settings, loadedKeys) : undefined;
      const bedrock = slots.bedrockSettings === undefined ? undefined : cleanBedrock(slots.bedrockSettings, loadedKeys);
      this.saved = { version: 3,
        ...(slots.anthropic ? { anthropic: { key: slots.anthropic.key, revision: slots.anthropic.revision } } : {}),
        ...(slots.openai ? { openai: { key: slots.openai.key, revision: slots.openai.revision } } : {}),
        ...(slots.azure ? { azure: { key: slots.azure.key, revision: slots.azure.revision } } : {}),
        ...(settings ? { azureSettings: settings } : {}),
        ...(slots.bedrock ? { bedrock: { key: slots.bedrock.key, revision: slots.bedrock.revision } } : {}),
        ...(bedrock ? { bedrockSettings: bedrock } : {}),
        ...(azureKeyName ? { azureKeyName } : {}),
        ...(named ? { azureKeys: Object.fromEntries(Object.entries(named).map(([id, s]) => [id, { name: s.name, key: s.key, revision: s.revision }])) } : {}),
      };
      if (azureKeyName && carriesKey({ deployments: [{ name: azureKeyName }] }, loadedKeys)) throw new Error("invalid key name");
      if (named && Object.values(named).some((s) => carriesKey({ deployments: [{ name: s.name }] }, loadedKeys))) throw new Error("invalid key name");
      for (const key of loadedKeys) secrets.add(key);
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw new Error("Can't read the runner's private credentials file. Sending is disabled.");
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  status(): CredentialStatus {
    const slot = (s?: Secret) => s ? { set: true, last4: s.key.slice(-4) } : { set: false };
    const settings = this.saved.azureSettings;
    const keys: AzureKeySlot[] = [{ id: AZURE_DEFAULT_KEY, name: this.saved.azureKeyName ?? DEFAULT_KEY_NAME, ...slot(this.saved.azure) },
      ...Object.entries(this.saved.azureKeys ?? {}).map(([id, s]) => ({ id, name: s.name, ...slot(s) }))];
    return { anthropic: slot(this.saved.anthropic), openai: slot(this.saved.openai), azure: { ...slot(this.saved.azure), ...(settings?.endpoint ? { endpoint: settings.endpoint } : {}), deployments: settings?.deployments ?? [], blockAnthropic: azureBlocksAnthropic(settings), keys }, bedrock: { ...slot(this.saved.bedrock), settings: this.saved.bedrockSettings } };
  }
  /** An Azure key by id: the primary one, or a named one. */
  private azureKey(id = AZURE_DEFAULT_KEY): Secret | undefined {
    return id === AZURE_DEFAULT_KEY ? this.saved.azure : this.saved.azureKeys?.[id];
  }
  private azureKeyIds(): Set<string> { return new Set([AZURE_DEFAULT_KEY, ...Object.keys(this.saved.azureKeys ?? {})]); }

  bedrock(): BedrockSettings | undefined { return this.saved.bedrockSettings; }
  setBedrock(input: BedrockSettings): CredentialStatus {
    const bedrockSettings = cleanBedrock(input, secrets);
    this.save({ ...this.saved, bedrockSettings });
    return this.status();
  }
  /** Azure's settings as saved: the endpoint and deployments, whether or not its key is set. */
  azure(): AzureSettings {
    return this.saved.azureSettings ?? { deployments: [] };
  }
  /**
   * A session's source as it is now. Undefined: its key isn't set, and nothing stands in for it. On
   * Azure, also no endpoint, or the session's deployment isn't listed any more. Without a
   * deployment, Azure's snapshot has none of a deployment's fields.
   */
  snapshot(source: BillingSource, deployment?: string): CredentialSnapshot | undefined {
    if (source === "subscription") return { source, revision: "subscription", file: this.file };
    if (isAccountSource(source)) return undefined;
    if (source === "bedrock") {
      const bedrock = this.saved.bedrockSettings;
      if (!bedrock || (deployment !== undefined && !bedrock.models.some((model) => model.id === deployment))) return undefined;
      const secret = bedrock.auth === "key" ? this.saved.bedrock : undefined;
      if (bedrock.auth === "key" && !secret) return undefined;
      return { source, file: this.file, bedrock, key: secret?.key, deployment, revision: `${secret?.revision ?? "profile"}:${settingsDigest(bedrock, deployment ?? null)}` };
    }
    if (source === "azure") return this.azureSnapshot(deployment);
    const secret = this.saved[source];
    if (!secret) return undefined;
    return { ...secret, source, file: this.file };
  }
  private azureSnapshot(deployment?: string): CredentialSnapshot | undefined {
    const settings = this.saved.azureSettings;
    const blockAnthropic = azureBlocksAnthropic(settings);
    if (deployment === undefined) {
      const secret = this.saved.azure;
      const endpoint = settings?.endpoint;
      if (!secret || !endpoint) return undefined;
      return { key: secret.key, source: "azure", file: this.file, endpoint, blockAnthropic, revision: `${secret.revision}:${settingsDigest(endpoint)}` };
    }
    const d = settings?.deployments.find((x) => x.name === deployment);
    if (!d) return undefined;
    const endpoint = d.endpoint ?? settings!.endpoint;
    const keyId = d.keyId ?? AZURE_DEFAULT_KEY;
    const secret = this.azureKey(keyId);
    // Fail closed: while the block is on, a deployment that is (or runs) an Anthropic model never starts.
    if (!endpoint || !secret || (blockAnthropic && azureBlockReason({ endpoint, deployment: d.name, model: d.model }))) return undefined;
    const pricing: AzurePricing = { ...(d.model ? { model: d.model } : {}), type: d.type ?? "global", ...(d.rates ? { rates: d.rates } : {}) };
    // The table's date too: new rates restart an idle session's private process, as changed ones do.
    const ratesDate = azureModelId(d.model) === "gpt-6.2-sol" ? AZURE_SOL_RATES_DATE : AZURE_RATES_DATE;
    // Only what's not the default joins the digest, so a deployment saved before keeps its revision.
    const extras = [...(keyId !== AZURE_DEFAULT_KEY ? [{ keyId }] : []), ...(d.api === "chat" ? [{ api: "chat" }] : []), ...(blockAnthropic ? [] : [{ blockAnthropic: false }])];
    return { key: secret.key, source: "azure", file: this.file, endpoint, deployment: d.name, ...(d.rates ? { rates: d.rates } : {}), pricing, keyId, api: d.api ?? "responses", blockAnthropic,
      revision: `${secret.revision}:${settingsDigest(endpoint, d.name, d.rates ?? null, d.model ?? null, pricing.type, ratesDate, ...extras)}` };
  }
  /** Why an Azure deployment can't start now, in a sentence that says where to fix it; undefined when it can. */
  azureProblem(deployment?: string): string | undefined {
    const settings = this.saved.azureSettings;
    if (!deployment) return settings?.deployments.length ? undefined : "Azure has no deployment. Add one in Settings, Azure.";
    const d = settings?.deployments.find((x) => x.name === deployment);
    if (!d) return `Azure deployment ${deployment} isn't in Settings, Azure.`;
    const endpoint = d.endpoint ?? settings!.endpoint;
    if (azureBlocksAnthropic(settings) && azureBlockReason({ endpoint, deployment: d.name, model: d.model })) return AZURE_ANTHROPIC_BLOCKED;
    if (!endpoint) return "Azure has no resource set. Set it in Settings, Azure.";
    const keyId = d.keyId ?? AZURE_DEFAULT_KEY;
    if (!this.azureKey(keyId)) {
      if (keyId === AZURE_DEFAULT_KEY) return `Azure's key ${JSON.stringify(this.saved.azureKeyName ?? DEFAULT_KEY_NAME)} isn't set. Set it in Settings, Azure.`;
      return `Azure deployment ${d.name}'s key was removed. Choose another key in Settings, Azure.`;
    }
    return undefined;
  }
  /** A key. Azure's settings come separately (`setAzure`); a browser from before sends them along. */
  set(source: CredentialSource, key: string, endpoint?: string, deployment?: string, rates?: TokenRates): CredentialStatus {
    // Validation errors are fixed text. Never register short invalid input as a redaction token:
    // doing so would replace ordinary letters in every subsequent protocol frame.
    if (!validSource(source) || typeof key !== "string" || key.length < 16 || key.length > 8192 || /\s|[\x00-\x1f\x7f]/.test(key)) throw new Error("Enter a valid key.");
    let settings = this.saved.azureSettings;
    if (source === "azure" && endpoint !== undefined) {
      // A browser from before: its one deployment merges into the row of that name (its key, API,
      // model and endpoint kept), and the block stays as it was.
      const list = settings?.deployments ?? [];
      const was = list.find((d) => d.name === deployment);
      const row = deployment ? { ...was, name: deployment, ...(rates ? { rates } : {}) } : undefined;
      const rest = list.filter((d) => d.name !== deployment);
      settings = azureSettings({ endpoint, deployments: row ? [row, ...rest] : rest, ...(settings?.blockAnthropic !== undefined ? { blockAnthropic: settings.blockAnthropic } : {}) }, [key, ...secrets], true, this.azureKeyIds(), settings);
    }
    if (carriesKey(settings, [key]) || this.keyNamesCarry([key])) throw new Error("Azure settings must not contain a key.");
    if (this.saved.bedrockSettings) cleanBedrock(this.saved.bedrockSettings, [key]);
    secrets.add(key);
    this.save({ ...this.saved, [source]: { key, revision: randomUUID() }, ...(settings ? { azureSettings: settings } : {}) });
    return this.status();
  }
  private keyNamesCarry(keys: Iterable<string>): boolean {
    const names = [this.saved.azureKeyName, ...Object.values(this.saved.azureKeys ?? {}).map((s) => s.name)].filter((n): n is string => !!n);
    return carriesKey({ deployments: names.map((name) => ({ name })) }, keys);
  }
  /**
   * A named Azure key: a new one (no id: its name and secret), or an existing one renamed, or its
   * secret replaced. Renaming keeps its revision, so no session restarts for a new name.
   */
  setAzureKey(input: { id?: unknown; name?: unknown; key?: unknown }): CredentialStatus {
    const name = keyName(input?.name);
    const key = input?.key === undefined || input.key === "" ? undefined : input.key;
    if (key !== undefined && (typeof key !== "string" || key.length < 16 || key.length > 8192 || /\s|[\x00-\x1f\x7f]/.test(key))) throw new Error("Enter a valid key.");
    const id = input?.id === undefined ? undefined : input.id;
    if (id !== undefined && (typeof id !== "string" || (id !== AZURE_DEFAULT_KEY && !this.saved.azureKeys?.[id]))) throw new Error("That Azure key was removed.");
    if (id === undefined && key === undefined) throw new Error("Enter the new key.");
    const others = [...(id === AZURE_DEFAULT_KEY ? [] : [this.saved.azureKeyName ?? DEFAULT_KEY_NAME]), ...Object.entries(this.saved.azureKeys ?? {}).filter(([k]) => k !== id).map(([, s]) => s.name)];
    if (others.some((other) => other.toLowerCase() === name.toLowerCase())) throw new Error(`An Azure key is already named ${name}.`);
    if (id === undefined && Object.keys(this.saved.azureKeys ?? {}).length + 1 >= AZURE_MAX_KEYS) throw new Error(`Azure can have up to ${AZURE_MAX_KEYS} keys.`);
    const known = [...secrets, ...(key ? [key] : [])];
    if (carriesKey({ deployments: [{ name }] }, known)) throw new Error("A key name must not contain a key.");
    if (key && (carriesKey(this.saved.azureSettings, [key]) || this.keyNamesCarry([key]))) throw new Error("Azure settings must not contain a key.");
    if (key && this.saved.bedrockSettings) cleanBedrock(this.saved.bedrockSettings, [key]);
    if (key) secrets.add(key);
    const next: Saved = { ...this.saved };
    if (id === AZURE_DEFAULT_KEY) {
      if (name === DEFAULT_KEY_NAME) delete next.azureKeyName; else next.azureKeyName = name;
      if (key) next.azure = { key, revision: randomUUID() };
    } else {
      const was = id ? this.saved.azureKeys![id]! : undefined;
      next.azureKeys = { ...this.saved.azureKeys, [id ?? randomUUID()]: { name, ...(key ? { key, revision: randomUUID() } : { key: was!.key, revision: was!.revision }) } };
    }
    this.save(next);
    return this.status();
  }
  /** A named key is removed; the primary key's secret is cleared, its name kept. Deployments using it can't start until they name another. */
  unsetAzureKey(input: { id?: unknown }): CredentialStatus {
    const id = input?.id;
    if (id === AZURE_DEFAULT_KEY) return this.unset("azure");
    if (typeof id !== "string" || !this.saved.azureKeys?.[id]) throw new Error("That Azure key was removed.");
    const { [id]: _gone, ...rest } = this.saved.azureKeys;
    const next: Saved = { ...this.saved, azureKeys: rest };
    if (!Object.keys(rest).length) delete next.azureKeys;
    this.save(next);
    return this.status();
  }
  /** Azure's endpoint (from a resource name or a URL) and its deployments, all at once. Its key is untouched. */
  setAzure(input: { endpoint?: unknown; deployments?: unknown; blockAnthropic?: unknown }): CredentialStatus {
    // A browser from before doesn't send the block: it stays as it was.
    const blockAnthropic = input?.blockAnthropic === undefined ? this.saved.azureSettings?.blockAnthropic : input.blockAnthropic;
    const settings = azureSettings({ ...input, ...(blockAnthropic === undefined ? {} : { blockAnthropic }) }, secrets, true, this.azureKeyIds(), this.saved.azureSettings);
    this.save({ ...this.saved, azureSettings: settings });
    return this.status();
  }
  /** Used only by the runner-to-runner encryption code. */
  azureForCopy() {
    if (!this.saved.azure) throw new Error("Set an Azure API key on the source runner first.");
    const keys = Object.entries(this.saved.azureKeys ?? {}).map(([id, s]) => ({ id, name: s.name, key: s.key }));
    return { key: this.saved.azure.key, settings: this.azure(), ...(this.saved.azureKeyName ? { keyName: this.saved.azureKeyName } : {}), ...(keys.length ? { keys } : {}) };
  }
  /** Import the key and settings in one write, leaving the other provider slots intact. */
  receiveAzureCopy(input: unknown, replace: boolean): boolean {
    const { key, settings, keyName: copiedName, keys } = (input ?? {}) as { key?: unknown; settings?: unknown; keyName?: unknown; keys?: unknown };
    const secret = { key, revision: randomUUID() };
    if (typeof key !== "string" || !validSecret(secret)) throw new Error("The copied Azure API key is invalid.");
    let named: Record<string, NamedSecret> | undefined;
    let name: string | undefined;
    try {
      // From a runner from before: no names and no other keys.
      named = keys === undefined ? undefined : readAzureKeys(Object.fromEntries((Array.isArray(keys) ? keys : [null]).map((k: any) => [k?.id, { name: k?.name, key: k?.key, revision: randomUUID() }])));
      name = copiedName === undefined ? undefined : keyName(copiedName);
    } catch { throw new Error("The copied Azure keys are invalid."); }
    const all = [key, ...Object.values(named ?? {}).map((s) => s.key)];
    const next = azureSettings(settings, [...all, ...secrets]);
    if ([name, ...Object.values(named ?? {}).map((s) => s.name)].some((n) => n && carriesKey({ deployments: [{ name: n }] }, [...all, ...secrets]))) throw new Error("The copied Azure keys are invalid.");
    const current = this.azure();
    const sameKeys = JSON.stringify(Object.entries(this.saved.azureKeys ?? {}).map(([id, s]) => [id, s.name, s.key])) === JSON.stringify(Object.entries(named ?? {}).map(([id, s]) => [id, s.name, s.key]));
    if (this.saved.azure?.key === key && this.saved.azureKeyName === name && sameKeys && JSON.stringify(current) === JSON.stringify(next)) return false;
    if (!replace && (this.saved.azure || this.saved.azureKeys || current.endpoint || current.deployments.length)) {
      throw new Error("The destination already has Azure credentials or settings. Select Replace existing Azure configuration to copy anyway.");
    }
    if (this.saved.bedrockSettings) for (const k of all) cleanBedrock(this.saved.bedrockSettings, [k]);
    for (const k of all) secrets.add(k);
    const saved: Saved = { ...this.saved, azure: { key, revision: secret.revision }, azureSettings: next };
    delete saved.azureKeyName; delete saved.azureKeys;
    this.save({ ...saved, ...(name ? { azureKeyName: name } : {}), ...(named ? { azureKeys: named } : {}) });
    return true;
  }
  unset(source: CredentialSource): CredentialStatus {
    if (!validSource(source)) throw new Error("Unknown credential source.");
    const next = { ...this.saved };
    delete next[source];
    this.save(next);
    return this.status();
  }
  private save(next: Saved) {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); writeFileSync(fd, JSON.stringify(next) + "\n"); } finally { closeSync(fd); }
      renameSync(temp, this.file);
      this.saved = next;
    } catch {
      try { unlinkSync(temp); } catch {}
      throw new Error("Couldn't save the runner's private credentials file.");
    }
  }
}
