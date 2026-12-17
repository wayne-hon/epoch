import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { biyingCases, checkBiying } from "./biying-verify";
import { builtinEndpoints } from "./endpoints";
import { getVendor } from "./vendors";

const args = process.argv.slice(2).filter((a) => a !== "--");
const all = biyingCases(builtinEndpoints);
if (!args.length) {
  console.log(
    `Dry run: ${all.length} samples. Use --live with document numbers or --all. Pro #313–321 and enterprise #291 are excluded.`,
  );
} else {
  if (args[0] !== "--live" || args.length < 2)
    throw new Error("Expected --live <ids...> or --live --all");
  const ids = args.slice(1).map(Number);
  const full = args.length === 2 && args[1] === "--all";
  if (!full && ids.some((id) => !all.some((r) => r.doc === id)))
    throw new Error("Unknown or unconfigured BY document");
  if (!process.env.BY_API_KEY) {
    try {
      const file = fileURLToPath(new URL("../../../.epoch/secret.json", import.meta.url));
      const key = JSON.parse(readFileSync(file, "utf8")).BY_API_KEY;
      if (typeof key === "string") process.env.BY_API_KEY = key.trim();
    } catch {
      throw new Error("Unable to load BY configuration");
    }
  }
  if (getVendor("biying")?.status !== "configured") throw new Error("BY is disabled or missing");
  const selected = all.filter((r) => full || ids.includes(r.doc));
  const results = await checkBiying(selected, {}, (r) => console.log(JSON.stringify(r)));
  if (results.length !== selected.length || results.some((r) => r.state !== "ok"))
    process.exitCode = 1;
}
