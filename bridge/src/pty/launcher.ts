// Where the clusty launcher lives (the shims call it by absolute path). Its own module, so
// doctor.ts can read it without importing the entry point main.ts. In a checkout that is
// bridge/bin/clusty, in the compiled binary the binary itself (runtime.ts).
import { CLUSTY_LAUNCHER } from "../runtime.ts";

export const CLUSTY_BIN = CLUSTY_LAUNCHER;
