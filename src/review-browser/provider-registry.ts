import { ChatGptProviderDriver } from "./chatgpt-provider-driver.js";
import { GeminiProviderDriver } from "./gemini-provider-driver.js";
import { WebUiProviderRegistry } from "./provider-driver.js";

/** Runtime provider registry shared by route validation and browser execution. */
export function createDefaultWebUiProviderRegistry(): WebUiProviderRegistry {
  const registry = new WebUiProviderRegistry();
  registry.register(new ChatGptProviderDriver());
  registry.register(new GeminiProviderDriver());
  return registry;
}
