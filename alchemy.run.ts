import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import { Config, Effect, Layer } from "effect";

export default Alchemy.Stack(
  "Philotic",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState().pipe(
      Layer.provide(passphraseEncryption().pipe(Layer.orDie)),
    ),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const name =
      stage === "prod"
        ? "philotic"
        : `philotic-${stage.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
    const serviceToken = yield* Config.String(
      "PHILOTIC_ACCESS_SERVICE_TOKEN_ID",
    ).pipe(Config.withDefault(""));
    const tokens = yield* Config.Redacted("PHILOTIC_TOKENS");
    const db = yield* Cloudflare.D1.Database("Corpus", {
      name: `${name}-corpus`,
      migrations: "./migrations",
    }).pipe(Alchemy.RemovalPolicy.protect(stage === "prod"));
    const worker = yield* Cloudflare.Worker("Api", {
      main: "./src/worker.ts",
      name,
      compatibility: {
        date: "2026-12-01",
        flags: ["nodejs_compat", "enable_abortsignal_rpc"],
      },
      workersDev: { enabled: true, previewsEnabled: false },
      access: serviceToken
        ? {
            policies: [
              { decision: "non_identity", include: [{ serviceToken }] },
            ],
          }
        : undefined,
      env: {
        DB: db,
        BUS: Cloudflare.DurableObject("PhiloticBus"),
        AI: Cloudflare.Workers.AI(),
        PHILOTIC_TOKENS: tokens,
      },
    });
    return { url: worker.url, databaseId: db.databaseId };
  }),
);
