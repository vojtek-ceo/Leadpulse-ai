import path from "node:path";
import { runStaticSecurityChecks } from "./securityCheck.js";

const root = path.resolve("..");
const checks = await runStaticSecurityChecks(root);
for (const check of checks) {
  console.log(`${check.passed ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`);
}
if (checks.some((check) => !check.passed)) process.exit(1);
