import { env } from "./config/env";
import { createApp } from "./app";
import { startAutomaticJobs } from "./automaticJobs";
import { startDailyEmployeeScopeInvalidation } from "./modules/employees/employeeScopeCaches";

const app = createApp();
startAutomaticJobs();
// En cada proceso web (no depende de los jobs): cachés de alcance al cambiar el día.
startDailyEmployeeScopeInvalidation();

app.listen(env.PORT, () => {
  console.info(`Backend API listening on http://localhost:${env.PORT}${env.API_PREFIX}`);
});
