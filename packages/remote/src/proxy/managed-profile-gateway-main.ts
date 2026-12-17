// Standalone entrypoint: parses the FLEET_PROFILE_* environment and serves
// the managed-profile loopback gateway. Built with `bun build --target bun`
// into a single file for production.
import {
  createManagedProfileGatewayServer,
  managedProfileGatewayConfigFromEnv,
} from "./managed-profile-gateway-server.js";

const config = await managedProfileGatewayConfigFromEnv(process.env);
const server = createManagedProfileGatewayServer(config, { serve: Bun.serve });
await server.start();
