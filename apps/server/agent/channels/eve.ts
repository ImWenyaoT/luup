import { timingSafeEqual } from "node:crypto";
import { localDev } from "eve/channels/auth";
import { eveChannel, type EveChannelConfig } from "eve/channels/eve";
import { z } from "zod";

const authenticateDev = localDev();
const chatContext = z.object({
  history: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string() })).optional(),
});

export const productChannel = {
  async auth(request) {
    const secret = process.env.LUUP_EVE_TOKEN;
    if (!secret) return authenticateDev(request);
    const authorization = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${secret}`);
    if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) return null;
    const mode = request.headers.get("x-luup-mode");
    const intent = request.headers.get("x-luup-intent");
    return {
      authenticator: "luup-api",
      principalId: "luup-api",
      principalType: "service",
      attributes: {
        luupMode: mode === "live" ? "live" : "deterministic",
        luupIntent: intent === "research" || intent === "scope" ? intent : "chat",
      },
    };
  },
  onMessage({ eve }) {
    const auth = eve.caller;
    if (auth?.authenticator !== "luup-api" || auth.attributes?.luupIntent !== "chat") return { auth };
    const { history } = chatContext.parse(eve.clientContext ?? {});
    return { auth, history, clientContext: [] };
  },
} satisfies EveChannelConfig;

export default eveChannel(productChannel);
