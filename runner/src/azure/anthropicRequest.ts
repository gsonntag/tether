export interface DeploymentOptions {
  deployment: string;
}

export const blocks = (content: any): any[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];

export const systemText = (content: any): string =>
  blocks(content).filter(block => block.type === "text").map(block => block.text).join("\n");

export function imageUrl(block: any): string | undefined {
  if (block.type !== "image") return;
  const source = block.source;
  if (source?.type === "base64") return `data:${source.media_type};base64,${source.data}`;
  if (source?.type === "url") return source.url;
}

export function functionTools(tools: any[] = []) {
  return tools.filter(tool => (!tool.type || tool.type === "custom") && tool.name && tool.input_schema)
    .map(tool => ({ name: tool.name, description: tool.description, parameters: tool.input_schema }));
}

export function functionChoice(choice: any, names: string[], named: (name: string) => object) {
  switch (choice?.type) {
    case "none": return "none";
    case "auto": return names.length ? "auto" : undefined;
    case "any": return names.length ? "required" : undefined;
    case "tool": return names.includes(choice.name) ? named(choice.name) : undefined;
  }
}
