import {
  Inter_400Regular,
  Inter_500Medium,
  Inter_600SemiBold,
  Inter_700Bold,
  useFonts,
} from "@expo-google-fonts/inter";
import { useMigrations } from "drizzle-orm/expo-sqlite/migrator";
import * as ImagePicker from "expo-image-picker";
import { Stack, useRouter } from "expo-router";
import * as SystemUI from "expo-system-ui";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { db } from "../data/db/client";
import { SQLiteMealLogRepository } from "../data/repositories/SQLiteMealLogRepository";
import { SQLiteSettingsRepository } from "../data/repositories/SQLiteSettingsRepository";
import { seedInitialData } from "../data/seedInitialData";
import migrations from "../drizzle/migrations/migrations";
import {
  checkPendingBriefingTap,
  clearBriefingTap,
  subscribeToBriefingTap,
  useMorningBriefingNotification,
} from "../features/nutrition/useMorningBriefingNotification";
import "../global.css";
import { getLocalDateString } from "../shared/utils/getLocalDateString";

// Ver §5 "Retención de fotos": 14 días desde createdAt, borrado físico +
// photoUri = null. Corre una vez por apertura de app, no es un background
// job (no hace falta: no es sensible al segundo).
const MEAL_PHOTO_RETENTION_DAYS = 14;

SystemUI.setBackgroundColorAsync("#0E0E12");

export default function RootLayout() {
  const router = useRouter();
  const { success, error } = useMigrations(db, migrations);
  const [seeded, setSeeded] = useState(false);
  const [fontsLoaded] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
  });
  const { ensureScheduled: ensureBriefingScheduled } =
    useMorningBriefingNotification();
  const briefingScheduledRef = useRef(false);
  // Fix M1: claves de taps del briefing ya manejados (cold start y
  // listener pueden entregar el mismo tap) — nunca navegar dos veces.
  const handledBriefingTapsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!success) return;
    seedInitialData().then(() => setSeeded(true));
  }, [success]);

  useEffect(() => {
    if (!success) return;
    // Fire-and-forget: no debe bloquear el arranque ni gatear seeded/fonts.
    new SQLiteMealLogRepository()
      .clearExpiredPhotos(MEAL_PHOTO_RETENTION_DAYS)
      .catch((err) => {
        console.warn("clearExpiredPhotos falló al abrir la app:", err);
      });
  }, [success]);
  useEffect(() => {
    if (!success || !seeded || !fontsLoaded) return;
    (async () => {
      try {
        const pending = await ImagePicker.getPendingResultAsync();
        if (pending && !("canceled" in pending && pending.canceled)) {
          const uri = (pending as ImagePicker.ImagePickerResult).assets?.[0]
            ?.uri;
          if (uri) {
            router.push({
              pathname: "/meal-capture",
              params: { photoUri: uri },
            });
          }
        }
      } catch {
        // no había resultado pendiente que recuperar
      }
    })();
  }, [success, seeded, fontsLoaded, router]);

  // (b) del paso 7: la hora del briefing no es un valor pasivo (§8) — se
  // reprograma también al guardar desde Perfil (ver profile.tsx), pero acá
  // se asegura que el trigger DAILY quede activo aunque el usuario nunca
  // haya abierto Perfil (usa el default de la fila, 8:00). Corre una vez
  // por apertura de app (ref), no en cada render, y es idempotente: ver
  // ensureScheduled (fix A2) — no reinicia un trigger que ya está bien.
  //
  // Fix A1 (auditoría paso 7): los settings se leen ACÁ, recién cuando las
  // migraciones terminaron (success && seeded) — antes se usaba
  // useSettings() en el cuerpo del RootLayout, que consultaba SQLite en
  // paralelo con useMigrations: en instalación limpia la tabla no existía
  // y en una actualización faltaba la columna briefing_hour (0009), la
  // promesa rechazaba sin manejo y el briefing no se programaba.
  useEffect(() => {
    if (!success || !seeded || !fontsLoaded) return;
    if (briefingScheduledRef.current) return;
    briefingScheduledRef.current = true;
    (async () => {
      try {
        const settings = await new SQLiteSettingsRepository().get();
        await ensureBriefingScheduled(
          settings.briefingHour,
          settings.briefingMinute,
        );
      } catch (err) {
        // Expo Go: schedule es no-op. Fuera de Expo Go, no bloquea el arranque.
        console.warn("No se pudo programar el morning briefing:", err);
      }
    })();
  }, [success, seeded, fontsLoaded, ensureBriefingScheduled]);

  // (c) del paso 7: capturar el tap de la notificación del briefing y
  // navegar a "ayer" en el historial nutricional. Dos mecanismos porque no
  // podemos usar el hook useLastNotificationResponse() (ver el comentario
  // grande en useMorningBriefingNotification.ts) — uno cubre que la app
  // arranque por el tap (cold start), el otro que ya estuviera corriendo.
  useEffect(() => {
    if (!success || !seeded || !fontsLoaded) return;

    const handled = handledBriefingTapsRef.current;
    let cancelled = false;

    function handleTap(key: string) {
      if (handled.has(key)) return; // mismo tap por el otro camino
      handled.add(key);
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      router.push(`/nutrition-day/${getLocalDateString(yesterday)}`);
      clearBriefingTap();
    }

    checkPendingBriefingTap()
      .then((key) => {
        if (key && !cancelled) handleTap(key);
      })
      .catch(() => {});

    let subscription: { remove: () => void } | null = null;
    subscribeToBriefingTap(handleTap)
      .then((sub) => {
        // Si el effect ya se limpió mientras se resolvía el import, no
        // dejar el listener colgado.
        if (cancelled) sub?.remove();
        else subscription = sub;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [success, seeded, fontsLoaded, router]);

  if (error) {
    return (
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View className="flex-1 items-center justify-center bg-bg-base">
          <Text className="text-danger">
            Error de migración: {error.message}
          </Text>
        </View>
      </GestureHandlerRootView>
    );
  }

  if (!success || !seeded || !fontsLoaded) {
    return (
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View className="flex-1 items-center justify-center bg-bg-base">
          <ActivityIndicator color="#F5C518" />
        </View>
      </GestureHandlerRootView>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: "#0E0E12" },
        }}
      />
    </GestureHandlerRootView>
  );
}
