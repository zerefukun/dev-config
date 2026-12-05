import { entry, inputs, publish } from "../_lib/gate.ts";
import { graded, legsIn, readyLeg } from "./coverage-floor.ts";

await entry(async () => {
  const [command] = Bun.argv.slice(2);
  if (command === "leg") {
    const read = inputs("shard", "leg");
    await readyLeg(read.shard, read.leg);
  } else if (command === "grade") {
    const read = inputs("legs", "shards", "step-summary");
    await publish(graded(await legsIn(read.legs, Number(read.shards))), read["step-summary"]);
  } else {
    throw new Error(`coverage-floor.main.ts takes leg or grade, not ${JSON.stringify(command)}`);
  }
});
