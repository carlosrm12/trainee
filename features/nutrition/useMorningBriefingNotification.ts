import Constants, { ExecutionEnvironment } from "expo-constants";
import type * as NotificationsType from "expo-notifications";
import { useCallback } from "react";
import { Platform } from "react-native";

const CHANNEL_ID = "morning-briefing";
// Identifier fijo en vez de guardar el id que devuelve
// scheduleNotificationAsync — así se puede cancelar/reprogramar sin tener
// que persistir nada aparte (ver §8 del doc de Fase 2: cancelar-y-
// reprogramar, mismo patrón que useRestTimer.ts pero con trigger DAILY).
const NOTIFICATION_ID = "morning-briefing-daily";

// Mismo problema y misma solución que useRestTimer.ts: Expo Go (SDK 53+)
// bloquea expo-notifications en Android apenas se importa de forma
// estática — nada de import estático acá, todo perezoso vía import()
// dinámico y solo fuera de Expo Go. Dentro de Expo Go, schedule()/cancel()
// no hacen nada (no hay forma de probar un trigger DAILY sin una build
// standalone — confirmado con el crash de cámara del paso 6, ver
// docs/PROGRESS.md).
const isExpoGo =
  Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

let notificationsModulePromise: Promise<typeof NotificationsType> | null = null;

function getNotifications(): Promise<typeof NotificationsType> | null {
  if (isExpoGo) return null;
  if (!notificationsModulePromise) {
    notificationsModulePromise = import("expo-notifications").then((mod) => {
      mod.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: true,
          shouldSetBadge: false,
        }),
      });
      return mod;
    });
  }
  return notificationsModulePromise;
}

async function ensureNotificationSetup(
  Notifications: typeof NotificationsType,
) {
  const current = await Notifications.getPermissionsAsync();
  if (current.status !== "granted") {
    await Notifications.requestPermissionsAsync();
  }
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: "Reporte matutino de nutrición",
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  }
}

async function cancelAndSchedule(
  Notifications: typeof NotificationsType,
  hour: number,
  minute: number,
) {
  await ensureNotificationSetup(Notifications);
  await Notifications.cancelScheduledNotificationAsync(NOTIFICATION_ID).catch(
    () => {
      // no había nada programado todavía, está bien
    },
  );
  await Notifications.scheduleNotificationAsync({
    identifier: NOTIFICATION_ID,
    content: {
      title: "Tu reporte de ayer está listo 🥗",
      body: "Mirá cómo te fue con tus macros.",
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DAILY,
      hour,
      minute,
      channelId: CHANNEL_ID,
    },
  });
}

// Fix A2 (auditoría paso 7): en el arranque NO se reprograma a ciegas. Un
// trigger DAILY recién programado dispara recién al día siguiente
// (limitación conocida), así que cancelar+reprogramar en cada apertura
// hacía que, si el usuario abre la app todos los días antes de la hora del
// briefing, la notificación nunca llegara a disparar. Solo se programa si
// no existe o si la hora guardada cambió.
//
// Forma del trigger en Android (DailyTrigger.toBundle() en el código
// nativo de expo-notifications 0.32): { type: "daily", hour, minute,
// channelId }. Se loguea una vez por arranque para confirmarlo en el APK.
let triggerShapeLogged = false;

async function ensureScheduledImpl(hour: number, minute: number) {
  const Notifications = await getNotifications();
  if (!Notifications) return; // Expo Go: no-op

  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  const existing = scheduled.find((n) => n.identifier === NOTIFICATION_ID);
  const trigger = existing?.trigger as
    | { type?: string; hour?: number; minute?: number }
    | null
    | undefined;

  if (!triggerShapeLogged) {
    triggerShapeLogged = true;
    console.log(
      "[morning-briefing] trigger programado actual:",
      JSON.stringify(trigger ?? null),
    );
  }

  if (
    trigger &&
    trigger.type === "daily" &&
    trigger.hour === hour &&
    trigger.minute === minute
  ) {
    return; // ya está programado con la misma hora: no tocarlo
  }
  await cancelAndSchedule(Notifications, hour, minute);
}

// Fix M2 (auditoría paso 7): todas las operaciones sobre el trigger pasan
// por una cola serial a nivel de módulo. Antes, varios toques rápidos en el
// stepper de Perfil lanzaban cancel+schedule concurrentes que se podían
// intercalar y dejar programada una hora vieja. Ahora cada operación espera
// a la anterior, y si al llegar su turno ya hay un pedido más nuevo en
// cola, se saltea — siempre gana la última hora pedida.
let queue: Promise<void> = Promise.resolve();
let requestSeq = 0;

function enqueue(op: () => Promise<void>): Promise<void> {
  const seq = ++requestSeq;
  const run = queue.then(async () => {
    if (seq !== requestSeq) return; // hay un pedido más nuevo: saltear
    await op();
  });
  // La cola nunca queda rechazada: un error no bloquea pedidos siguientes.
  queue = run.catch(() => {});
  return run;
}

export function useMorningBriefingNotification() {
  // Cancela lo que hubiera programado y reprograma con la hora/minuto
  // nuevos — el sistema operativo repite el trigger DAILY solo, no hace
  // falta reprogramar cada noche (§8). Lo usa Perfil al guardar la hora:
  // ahí sí se reprograma siempre.
  const schedule = useCallback(
    (hour: number, minute: number) =>
      enqueue(async () => {
        const Notifications = await getNotifications();
        if (!Notifications) return; // Expo Go: no-op, no hay como probarlo acá
        await cancelAndSchedule(Notifications, hour, minute);
      }),
    [],
  );

  // Para el arranque (app/_layout.tsx): idempotente, no reinicia el trigger.
  const ensureScheduled = useCallback(
    (hour: number, minute: number) =>
      enqueue(() => ensureScheduledImpl(hour, minute)),
    [],
  );

  const cancel = useCallback(
    () =>
      enqueue(async () => {
        const Notifications = await getNotifications();
        if (!Notifications) return;
        await Notifications.cancelScheduledNotificationAsync(
          NOTIFICATION_ID,
        ).catch(() => {});
      }),
    [],
  );

  return { schedule, ensureScheduled, cancel };
}

// DEBUG: quitar antes del merge — desde acá hasta el final de
// scheduleDebugBriefing(). Notificación de prueba a 10 s para probar el tap
// sin esperar al trigger DAILY. Identifier distinto y fuera de enqueue(): no
// cancela ni reprograma "morning-briefing-daily" (la prueba de A2 depende de
// eso) y no consume un turno de la cola serial (podría saltear un schedule()
// real pendiente).
const DEBUG_NOTIFICATION_ID = "morning-briefing-debug";

export async function scheduleDebugBriefing(): Promise<boolean> {
  const Notifications = await getNotifications();
  if (!Notifications) return false; // Expo Go: no-op
  await ensureNotificationSetup(Notifications);
  await Notifications.scheduleNotificationAsync({
    identifier: DEBUG_NOTIFICATION_ID,
    content: {
      title: "Tu reporte de ayer está listo 🥗",
      body: "Mirá cómo te fue con tus macros.",
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
      seconds: 10,
      repeats: false,
      channelId: CHANNEL_ID,
    },
  });
  return true;
}

// A diferencia de programar/cancelar, capturar el TAP de la notificación
// normalmente se hace con el hook Notifications.useLastNotificationResponse()
// (así lo plantea §9 del doc) — pero acá no podemos usarlo: es un hook de
// React, y solo tenemos el módulo disponible después de un import()
// dinámico (nunca estático, por Expo Go). Un hook no se puede llamar
// condicionalmente ni desde un módulo resuelto async sin romper las reglas
// de hooks. Se reemplaza por el equivalente sin hook: un listener +un
// chequeo puntual de "¿la app se abrió por un tap?", combinados dan la
// misma cobertura (cold start y app ya corriendo) que el hook envuelve.
//
// Fix M1 (auditoría paso 7): los dos caminos pueden entregar el MISMO tap
// (en cold start el listener también puede recibir la respuesta que abrió
// la app), y la última respuesta queda en memoria mientras viva el proceso
// (un remount del root volvía a navegar). Por eso:
//  - ambos devuelven una clave única del tap (identifier + fecha de disparo)
//    para que el llamador deduplique con un ref;
//  - después de manejarla se limpia con clearLastNotificationResponseAsync().
type NotificationResponse = NotificationsType.NotificationResponse;

function tapKey(response: NotificationResponse): string | null {
  const { request, date } = response.notification;
  if (request.identifier !== NOTIFICATION_ID && request.identifier !== DEBUG_NOTIFICATION_ID) return null; // DEBUG: quitar antes del merge
  return `${request.identifier}:${date}`;
}

// (1) Cubre el caso de que la app estuviera cerrada y se abra por el tap.
// Devuelve la clave del tap del briefing, o null si no hubo.
export async function checkPendingBriefingTap(): Promise<string | null> {
  const Notifications = await getNotifications();
  if (!Notifications) return null;
  const response = await Notifications.getLastNotificationResponseAsync();
  return response ? tapKey(response) : null;
}

// (2) Cubre el caso de que la app ya estuviera corriendo (foreground o
// background con proceso vivo) cuando se toca la notificación.
export async function subscribeToBriefingTap(
  onTap: (key: string) => void,
): Promise<{ remove: () => void } | null> {
  const Notifications = await getNotifications();
  if (!Notifications) return null;
  return Notifications.addNotificationResponseReceivedListener((response) => {
    const key = tapKey(response);
    if (key) onTap(key);
  });
}

// Se llama después de navegar por un tap, para que un remount del root no
// vuelva a encontrar la misma respuesta y navegue de nuevo.
export async function clearBriefingTap(): Promise<void> {
  const Notifications = await getNotifications();
  if (!Notifications) return;
  await Notifications.clearLastNotificationResponseAsync().catch(() => {});
}
