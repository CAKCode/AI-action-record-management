export interface OutputFormatter { push(text: string, final?: boolean): string }
export interface OutputController {
  toggle(button: HTMLElement): Promise<void>;
  formatter(format: string): OutputFormatter;
  dispose(): void;
  updateFontSize(size: string): void;
  readonly expandedKey: string;
}
export function createOutputController(context: { locale: string; fontSize: string; taskId: string; translate: (key: string) => string }): OutputController;
