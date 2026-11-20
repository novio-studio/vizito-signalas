import { runProbe } from "../src/ipr/probe";

const result = await runProbe();
if ("error" in result) {
  console.error("IPR probe failed:", result.error);
  process.exitCode = 1;
} else {
  console.log(`HTTP ${result.status}, groups: ${result.groups.length}`);
  for (const g of result.groups) {
    console.log(`- ${g.healthcareServiceName} | earliest ${g.earliestTime} (Europe/Vilnius) | ${g.periodTimesCount} times`);
  }
}
