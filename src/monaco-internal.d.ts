declare module "monaco-editor/esm/vs/editor/common/diff/linesDiffComputers.js" {
  interface LineRange {
    startLineNumber: number;
    endLineNumberExclusive: number;
  }
  interface TextRange {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
  }
  interface LineChange {
    original: LineRange;
    modified: LineRange;
    innerChanges?: { originalRange: TextRange; modifiedRange: TextRange }[];
  }
  export const linesDiffComputers: {
    getDefault(): {
      computeDiff(
        original: string[],
        modified: string[],
        options: {
          ignoreTrimWhitespace: boolean;
          maxComputationTimeMs: number;
          computeMoves: boolean;
        },
      ): { changes: LineChange[]; hitTimeout: boolean };
    };
  };
}
