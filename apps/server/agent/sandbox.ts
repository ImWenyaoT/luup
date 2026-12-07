import { DefaultSandbox, defineSandbox } from "eve/sandbox";

// Luup's tools do not require a shell. Open the sandbox only on explicit access.
export const environment = DefaultSandbox.environment({ idleTimeoutMs: 0, justBash: { autoInstall: false } });
export default defineSandbox(() => environment.open());
