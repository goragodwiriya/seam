/// <reference lib="webworker" />
import { computeChunks } from "./merge";
import type { DiffOptions } from "./protocol";

/** Computes difference blocks off the UI thread so typing never stalls. */
self.onmessage = (
  e: MessageEvent<{ id: number; left: string[]; right: string[]; options: DiffOptions }>,
) => {
  const { id, left, right, options } = e.data;
  postMessage({ id, result: computeChunks(left, right, options) });
};
