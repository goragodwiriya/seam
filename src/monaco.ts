import type { FileInfo } from "./protocol";
import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import "monaco-editor/esm/vs/editor/editor.all";
import "monaco-editor/esm/vs/basic-languages/monaco.contribution";
import "monaco-editor/esm/vs/language/json/monaco.contribution";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";

self.MonacoEnvironment = {
  getWorker: (_, label) =>
    label === "json" ? new JsonWorker() : new EditorWorker(),
};
loader.config({ monaco });
monaco.editor.defineTheme("yaru", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#1b1d22",
    "editorLineNumber.foreground": "#898b97",
    "diffEditor.insertedLineBackground": "#365f433d",
    "diffEditor.removedLineBackground": "#8e434330",
    "diffEditor.insertedTextBackground": "#499d5a55",
    "diffEditor.removedTextBackground": "#cd616255",
  },
});
monaco.editor.defineTheme("monokai", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "keyword", foreground: "F92672" },
    { token: "string", foreground: "E6DB74" },
    { token: "number", foreground: "AE81FF" },
    { token: "comment", foreground: "999686" },
    { token: "type", foreground: "66D9EF" },
  ],
  colors: {
    "editor.background": "#272822",
    "editor.foreground": "#F8F8F2",
    "editorLineNumber.foreground": "#949581",
  },
});

export function language(file: Pick<FileInfo, "path" | "shebang">) {
  const name = file.path.split("/").pop()!.toLowerCase();
  const langs = monaco.languages.getLanguages();
  const match =
    langs.find((l) => l.filenames?.some((n) => n.toLowerCase() === name)) ??
    langs.find((l) =>
      l.extensions?.some((e) => name.endsWith(e.toLowerCase())),
    );
  if (match) return match.id;
  const interpreters: [RegExp, string][] = [
    [/\bpython[\d.]*/, "python"],
    [/\b(?:bash|sh|zsh|ksh)\b/, "shell"],
    [/\b(?:node|deno|bun)\b/, "javascript"],
    [/\bruby\b/, "ruby"],
    [/\bperl\b/, "perl"],
    [/\bphp\b/, "php"],
    [/\blua\b/, "lua"],
    [/\bRscript\b/, "r"],
  ];
  return (
    interpreters.find(([pattern]) => pattern.test(file.shebang))?.[1] ??
    "plaintext"
  );
}

export function themeName(theme: string) {
  return theme === "light" ? "vs" : theme === "monokai" ? "monokai" : "yaru";
}
export { monaco };
