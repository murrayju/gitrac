/**
 * Bun imports `.md` files as text (`import text from './x.md' with { type:
 * 'text' }`), and `bun build --compile` embeds that text in the binary. Type
 * it as such so `tsc --noEmit` accepts the import in `src/cli/skill-content.ts`.
 */
declare module '*.md' {
  const content: string;
  export default content;
}
