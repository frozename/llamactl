import { runCellHelperIfRequested } from "@cell/backends/helper-entry";
import { createNodeService } from "@cell/node";
import { createExchangeConnect, runClient } from "@cell/sdk";

if (await runCellHelperIfRequested()) process.exit(0);
process.stdout.write(
  `${JSON.stringify({ createNodeService: typeof createNodeService, runClient: typeof runClient, createExchangeConnect: typeof createExchangeConnect })}\n`,
);
