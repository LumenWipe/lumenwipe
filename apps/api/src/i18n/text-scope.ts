import { AsyncLocalStorage } from "async_hooks";

const scopes = new AsyncLocalStorage<TextScope>();

/**
 * One response's scope: whether anything kept a localized text while answering it, so a body that
 * carries none (the OpenAPI document, an account read with no warning) is written without being
 * walked. A message kept outside the request that answers with it is not noted, so nothing that
 * keeps one is cached across requests.
 */
export class TextScope {
  private noted = false;

  get carriesText(): boolean {
    return this.noted;
  }

  run(fn: () => void): void {
    scopes.run(this, fn);
  }

  note(): void {
    this.noted = true;
  }
}

export function noteLocalizedText(): void {
  scopes.getStore()?.note();
}
