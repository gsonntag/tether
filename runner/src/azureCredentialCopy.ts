import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import type { AzureCopyRequest, ResultMsg } from "../../shared/protocol";
import { redact, type CredentialStore } from "./credentials";

const encodePublicKey = (key: KeyObject) => key.export({ type: "spki", format: "der" }).toString("base64url");
const aesKey = (privateKey: KeyObject, peer: string) => {
  const publicKey = createPublicKey({ key: Buffer.from(peer, "base64url"), type: "spki", format: "der" });
  return Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey, publicKey }), "", "tether azure credential copy v1", 32));
};

/** The relay forwards ciphertext. Only the selected runner has the receiving private key. */
export class AzureCredentialCopy {
  private readonly keys = generateKeyPairSync("x25519");
  readonly publicKey = encodePublicKey(this.keys.publicKey);

  constructor(private readonly credentials: CredentialStore) {}

  handle(request: AzureCopyRequest, onChange: () => void): Pick<ResultMsg, "ok" | "data" | "error"> {
    try {
      if (request.action === "export") return { ok: true, data: this.seal(request.targetKey) };
      if (request.action !== "import") throw new Error("Invalid Azure copy request.");
      const input = this.open(request.sealed);
      if (this.credentials.receiveAzureCopy(input, request.replace === true)) onChange();
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? redact(error.message) : "Couldn't copy Azure credentials." };
    }
  }

  private seal(targetKey: string): string {
    const config = this.credentials.azureForCopy();
    try {
      const sender = generateKeyPairSync("x25519");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", aesKey(sender.privateKey, targetKey), iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(config), "utf8"), cipher.final()]);
      return `${encodePublicKey(sender.publicKey)}.${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
    } catch {
      throw new Error("Couldn't encrypt Azure credentials for the destination runner.");
    }
  }

  private open(sealed: string): unknown {
    try {
      const [sender, payload] = sealed.split(".", 2) as [string, string];
      const data = Buffer.from(payload, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", aesKey(this.keys.privateKey, sender), data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8"));
    } catch {
      throw new Error("Couldn't decrypt Azure credentials on the destination runner.");
    }
  }
}
