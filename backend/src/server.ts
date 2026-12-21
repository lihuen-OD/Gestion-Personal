import { env } from "./config/env";
import { createApp } from "./app";
import { startAutomaticJobs } from "./automaticJobs";
import { startDailyEmployeeScopeInvalidation } from "./modules/employees/employeeScopeCaches";
import { startNetworkTransferReporter } from "./shared/observability/networkTransferMetrics";

const app = createApp();
startAutomaticJobs();
// En cada proceso web (no depende de los jobs): cachés de alcance al cambiar el día.
startDailyEmployeeScopeInvalidation();
// NT1: no-op salvo NETWORK_TRANSFER_METRICS_ENABLED=true.
startNetworkTransferReporter();

app.listen(env.PORT, () => {
  console.info(`Backend API listening on http://localhost:${env.PORT}${env.API_PREFIX}`);
});
