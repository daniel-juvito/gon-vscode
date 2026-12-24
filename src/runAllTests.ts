// Test entry (no VS Code host required).
import "./range.test";
import "./protocol.test";
import "./goerrors.test";
import "./edits.test";
import { run as grammar } from "./grammar.test";
import { run as diagnostics } from "./diagnostics.test";

async function main(): Promise<void> {
  await grammar();
  await diagnostics();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
