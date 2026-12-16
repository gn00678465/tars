// T54(c): a tars process killed after Pi wrote a tool result and before tars projected it.
// bun prompt-layers-child.ts '{"home":…,"url":…}'
import type { FakeAnthropic } from "../../fakes/anthropic.ts";
import { all, piHarness } from "./pi-fixture.ts";

const plan = JSON.parse(process.argv[2] ?? "{}") as { home: string; url: string };
const results = () =>
  all(h.db, "SELECT 1 FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.tool-result'");

const h = await piHarness({
  home: plan.home,
  fake: { url: plan.url } as FakeAnthropic,
  engine: {
    schedule: (run: () => void) => {
      if (results().length > 0) process.kill(process.pid, "SIGKILL");
      queueMicrotask(run);
    },
  },
});
h.runTars = async () => ({ exit: 0, stdout: "sunny\n", stderr: "", truncated: false }) as never;
const out = await h.turn("weather?");
// The kill point was never reached.
process.stderr.write(`${JSON.stringify(out)}\n`);
process.exit(3);
