import { expect, test, type Page } from "@playwright/test";

// F1 — journey del fichador standalone con el API mockeado: nada sale a un
// backend real ni escribe datos. Desde F3 MediaPipe es self-hosted: el
// detector real carga del mismo origin y, con la cámara falsa de Chromium
// (sin rostro), informa "No se detectó una cara". La captura+envío de la
// foto necesita un rostro real, así que el envío/resultado se cubren en
// src/pages/TimeClockPage.test.tsx con la cámara mockeada.
const employee = { id: "employee-1", dni: "30123456", firstName: "Ana", lastName: "Gomez", name: "Gomez, Ana" };
const DEVICE_ID = "00000000-0000-4000-8000-000000000001";
const DEVICE_SECRET = "e2e-individual-device-secret";
// F6: cada request operativo lleva la identidad individual del equipo.
const DEVICE_AUTHORIZATION = `ClockDevice ${DEVICE_ID}.${DEVICE_SECRET}`;

type ApiCall = { call: string; authorization: string | undefined; legacyToken: string | undefined };

async function mockApi(page: Page, options: { revokeOperational?: boolean } = {}) {
  const apiCalls: ApiCall[] = [];
  await page.route("http://127.0.0.1:59999/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, "");
    const headers = request.headers();
    apiCalls.push({ call: `${request.method()} ${path}`, authorization: headers.authorization, legacyToken: headers["x-clock-device-token"] });
    if (path === "/clock/device/status") return route.fulfill({ json: { data: { id: DEVICE_ID, name: "TEST E2E", status: "ACTIVE" } } });
    if (path.startsWith("/clock/") && !path.startsWith("/clock/device/") && options.revokeOperational) {
      return route.fulfill({ status: 403, json: { error: { code: "CLOCK_DEVICE_REVOKED", message: "Este dispositivo fue deshabilitado por RRHH." } } });
    }
    if (path === "/clock/employees") {
      // Como el backend: un término numérico filtra por DNI (substring); un nombre devuelve al empleado.
      const term = new URL(request.url()).searchParams.get("search") ?? "";
      return route.fulfill({ json: { data: /^\d+$/.test(term) && !employee.dni.includes(term) ? [] : [employee] } });
    }
    if (path === "/clock/status") return route.fulfill({ json: { data: { employee, openShift: null } } });
    return route.fulfill({ status: 404, json: { error: { code: "ROUTE_NOT_FOUND" } } });
  });
  return apiCalls;
}

async function seedActiveIdentity(page: Page) {
  await page.addInitScript(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("fichador-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("identity");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction("identity", "readwrite");
      tx.objectStore("identity").put({ id: "00000000-0000-4000-8000-000000000001", secret: "e2e-individual-device-secret" }, "current");
      tx.oncomplete = () => resolve();
    };
  }));
}

test("abre, busca, selecciona, abre la cámara, cancela y vuelve al inicio sin fichar", async ({ page }) => {
  const apiCalls = await mockApi(page);
  await seedActiveIdentity(page);
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeVisible();
  // Etapa 2: sin persona elegida no hay ninguna acción de fichada.
  await expect(page.getByRole("button", { name: /Marcar (ingreso|salida)/ })).toHaveCount(0);

  await page.getByLabel("Buscar por nombre, apellido o DNI").fill("Gomez");
  await page.getByRole("button", { name: /Gomez, Ana/ }).click();
  await expect(page.getByText("DNI 30123456")).toBeVisible();

  await page.getByRole("button", { name: /Marcar ingreso/ }).click();
  await expect(page.getByRole("heading", { name: "Confirmar fichada con foto" })).toBeVisible();
  await expect.poll(() => page.locator("video.face-video").evaluate((video: HTMLVideoElement) => Boolean(video.srcObject))).toBe(true);
  await expect(page.getByText("No se detectó una cara.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Confirmar ingreso" })).toBeDisabled();

  await page.getByRole("button", { name: "Cancelar" }).click();
  await expect(page.getByRole("heading", { name: "Confirmar fichada con foto" })).toBeHidden();
  await page.getByRole("button", { name: "Cambiar empleado" }).click();
  await expect(page.getByLabel("Buscar por nombre, apellido o DNI")).toHaveValue("");

  // F8: operación sólo por /api/clock/*; nada del namespace legacy. Sin
  // heartbeat: sólo la verificación al abrir y la actividad real.
  expect(apiCalls.map(({ call }) => call)).toEqual(["GET /clock/device/status", "GET /clock/device/status", "GET /clock/employees", "POST /clock/status"]);
  expect(apiCalls.some(({ call }) => call.includes("time-entries"))).toBe(false);
  // Todas las llamadas (estado del equipo y operativas) usan la credencial
  // individual; ninguna manda el token compartido retirado.
  for (const { call, authorization, legacyToken } of apiCalls) {
    expect(authorization, call).toBe(DEVICE_AUTHORIZATION);
    expect(legacyToken, call).toBeUndefined();
  }
});

// §32: la persona se busca por nombre, apellido o DNI y se identifica como
// "Apellido Nombre" + "DNI <completo>". Nunca se muestra el legajo, y el DNI no
// queda en la consola ni en el almacenamiento del equipo.
for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
  test(`§32 — búsqueda por DNI desde 2 dígitos e identidad sin legajo, sin desborde (${viewport.width}x${viewport.height})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const consoleText: string[] = [];
    page.on("console", (message) => consoleText.push(message.text()));
    const apiCalls = await mockApi(page);
    await seedActiveIdentity(page);
    await page.goto("/");

    const search = page.getByLabel("Buscar por nombre, apellido o DNI");
    await expect(search).toHaveAttribute("placeholder", "Nombre, apellido o DNI");
    const row = page.getByRole("button", { name: /Gomez, Ana/ });
    // Desde 2 dígitos, igual que nombre y apellido; progresivo hasta el DNI completo.
    for (const digits of ["30", "301", "3012", "30123456"]) {
      await search.fill(digits);
      await expect(row).toContainText("DNI 30123456");
      await expect(row.locator(".kiosk-row-meta mark")).toHaveText(digits);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await row.click();

    await expect(page.locator(".kiosk-person h2")).toHaveText("Gomez Ana");
    await expect(page.locator(".kiosk-person")).toContainText("DNI 30123456");
    const visible = await page.locator("body").innerText();
    expect(visible).not.toMatch(/Legajo|DNI terminado en/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expect(page.getByRole("button", { name: /Marcar ingreso/ })).toBeInViewport();

    expect(apiCalls.some(({ call }) => call === "GET /clock/employees")).toBe(true);
    for (const digits of ["30", "301", "3012", "30123456"]) expect(consoleText.join("\n")).not.toContain(`search=${digits}`);
    expect(consoleText.join("\n")).not.toContain("30123456");
    const stored = await page.evaluate(async () => {
      const local = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
      const databases = await indexedDB.databases();
      const values: unknown[] = [];
      for (const { name } of databases) {
        if (!name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (const storeName of Array.from(db.objectStoreNames)) {
          values.push(await new Promise((resolve) => {
            const read = db.transaction(storeName).objectStore(storeName).getAll();
            read.onsuccess = () => resolve(read.result);
          }));
        }
        db.close();
      }
      return local + JSON.stringify(values);
    });
    expect(stored).not.toContain("30123456");
  });
}

test("dev con backend apagado: error de red sin CSP de hosting", async ({ page }) => {
  await seedActiveIdentity(page);
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to connect/i.test(message.text())) violations.push(message.text());
  });
  const failure = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/api/clock/device/status"));
  const response = await page.goto("/");
  expect(response!.headers()["content-security-policy"]).toBeUndefined();
  expect((await failure).failure()?.errorText).toContain("ERR_CONNECTION_REFUSED");
  await expect(page.getByText(/No hay conexión con el servidor/)).toBeVisible();
  expect(violations).toEqual([]);
});

test("RRHH revoca con la app abierta: el siguiente request bloquea el fichador sin reintentos", async ({ page }) => {
  const apiCalls = await mockApi(page, { revokeOperational: true });
  await seedActiveIdentity(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeVisible();

  await page.getByLabel("Buscar por nombre, apellido o DNI").fill("Gomez");

  await expect(page.getByRole("heading", { name: "Dispositivo deshabilitado" })).toBeVisible();
  await expect(page.getByText("Este dispositivo fue deshabilitado por RRHH.", { exact: false })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeHidden();
  await expect(page.getByRole("button", { name: /Gomez, Ana/ })).toBeHidden();
  await expect(page.getByRole("button", { name: "Configurar como nuevo dispositivo" })).toBeVisible();
  // La identidad local no se borra sola: sigue en IndexedDB hasta que alguien confirme.
  const stored = await page.evaluate(() => new Promise<unknown>((resolve) => {
    const request = indexedDB.open("fichador-device", 1);
    request.onsuccess = () => {
      const read = request.result.transaction("identity").objectStore("identity").get("current");
      read.onsuccess = () => resolve(read.result);
    };
  }));
  expect(stored).toMatchObject({ id: DEVICE_ID });
  await page.waitForTimeout(1_000);
  expect(apiCalls.filter(({ call }) => call.startsWith("GET /clock/employees"))).toHaveLength(1);
});

test("ACTIVE ocioso 30 minutos: el reloj sigue y no sale ninguna solicitud periódica", async ({ page }) => {
  await page.clock.install();
  const apiCalls = await mockApi(page);
  await seedActiveIdentity(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeVisible();
  const opened = apiCalls.map(({ call }) => call);
  expect(opened.every((call) => call === "GET /clock/device/status")).toBe(true);

  await page.clock.runFor(30 * 60_000);

  await expect(page.getByLabel("Buscar por nombre, apellido o DNI")).toBeVisible();
  expect(apiCalls.map(({ call }) => call)).toEqual(opened);
});

test("RRHH revoca un equipo ocioso: sigue mostrando el reloj y la primera búsqueda lo bloquea, sin reintentos", async ({ page }) => {
  const apiCalls = await mockApi(page, { revokeOperational: true });
  await seedActiveIdentity(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(apiCalls.every(({ call }) => call === "GET /clock/device/status")).toBe(true);

  await page.getByLabel("Buscar por nombre, apellido o DNI").fill("Gomez");
  await expect(page.getByRole("heading", { name: "Dispositivo deshabilitado" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeHidden();
  await page.waitForTimeout(1_000);
  expect(apiCalls.filter(({ call }) => !call.startsWith("GET /clock/device/status")).map(({ call }) => call)).toEqual(["GET /clock/employees"]);
});

test("enrolamiento explícito: registra, muestra código y libera al ser aprobado", async ({ page }) => {
  await page.route("http://127.0.0.1:59999/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    if (path === "/clock/device/register") return route.fulfill({ status: 201, json: { data: { device: { id: "00000000-0000-4000-8000-000000000002", status: "PENDING", pairingCode: "ABCD-2345", pairingExpiresAt: new Date(Date.now() + 600_000).toISOString() }, secret: "individual-secret" } } });
    if (path === "/clock/device/status") {
      return route.fulfill({ json: { data: { id: "00000000-0000-4000-8000-000000000002", name: "TEST E2E", status: "ACTIVE" } } });
    }
    return route.fulfill({ status: 404, json: { error: { code: "ROUTE_NOT_FOUND" } } });
  });
  await page.goto("/");
  // F10: en el navegador recomienda instalar antes de configurar, sin términos técnicos.
  await expect(page.getByText("Instalá el fichador en este equipo")).toBeVisible();
  await expect(page.getByText("Cómo dejar este equipo listo")).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/PWA|standalone/i);
  await page.getByRole("button", { name: "Configurar dispositivo" }).click();
  await expect(page.getByText("ABCD-2345")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Esperando aprobación" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeVisible({ timeout: 12_000 });
});

for (const path of ["/legajos", "/configuracion", "/usuarios", "/auditoria"]) {
  test(`${path} no existe en el fichador: 404 propio, sin endpoints administrativos`, async ({ page }) => {
    const apiCalls = await mockApi(page);
    await seedActiveIdentity(page);
    await page.goto(path);

    await expect(page.getByRole("heading", { name: "Página no encontrada" })).toBeVisible();
    await page.getByRole("link", { name: "Ir al fichador" }).click();
    await expect(page.getByRole("heading", { name: "Fichador de personal" })).toBeVisible();
    expect(apiCalls.map(({ call }) => call)).toEqual(["GET /clock/device/status", "GET /clock/device/status"]);
  });
}
