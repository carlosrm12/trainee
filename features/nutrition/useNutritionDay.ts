import { SQLiteMealLogRepository } from "@/data/repositories/SQLiteMealLogRepository";
import { SQLiteNutritionDayReportRepository } from "@/data/repositories/SQLiteNutritionDayReportRepository";
import type { NutritionProfile } from "@/domain/entities";
import { useCallback, useEffect, useRef, useState } from "react";
import { computeMealTotals, type DailyTotals } from "./computeMealTotals";
import { generateDayReport } from "./generateDayReport";
import { useGeminiApiKey } from "./useGeminiApiKey";
import { useNutritionProfile } from "./useNutritionProfile";

const mealLogRepo = new SQLiteMealLogRepository();
const dayReportRepo = new SQLiteNutritionDayReportRepository();

// Espejo de la "Condición única" del doc (§9): las dos causas (sin
// mealLogs, sin nutritionProfile) convergen acá en un solo chequeo antes
// de decidir si vale la pena llamar a Gemini — nunca dos guards separados
// que alguien podría implementar distinto entre la notificación y la
// apertura manual, porque los dos casos terminan en esta misma pantalla.
export type DayReportState =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "no-profile"; totals: DailyTotals }
  | { status: "no-api-key"; totals: DailyTotals }
  | { status: "generating"; totals: DailyTotals }
  | { status: "ready"; totals: DailyTotals; reportText: string }
  | { status: "error"; totals: DailyTotals };

// Fix A3 (auditoría paso 7): antes, cada recarga del perfil creaba un
// objeto `profile` nuevo → `load` cambiaba de identidad → el effect volvía
// a correr y, como el primer reporte todavía no estaba guardado, llamaba a
// Gemini de nuevo. Ahora:
//  - `load` no depende de objetos: lee perfil/key de refs, y el effect solo
//    dispara cuando cambia una clave de entrada (fecha, profile.updatedAt,
//    key, o un refresh explícito);
//  - una generación en curso por fecha se comparte (nunca dos fetch para
//    el mismo día a la vez);
//  - cada carga tiene un token: resultados de cargas viejas se descartan.
export function useNutritionDay(date: string) {
  const {
    profile,
    loading: profileLoading,
    reload: reloadProfile,
  } = useNutritionProfile();
  const {
    apiKey,
    loading: apiKeyLoading,
    reload: reloadApiKey,
  } = useGeminiApiKey();
  const [state, setState] = useState<DayReportState>({ status: "loading" });
  const [refreshNonce, setRefreshNonce] = useState(0);

  const profileRef = useRef<NutritionProfile | null>(profile);
  const apiKeyRef = useRef<string | null>(apiKey);
  useEffect(() => {
    profileRef.current = profile;
    apiKeyRef.current = apiKey;
  }, [profile, apiKey]);

  const tokenRef = useRef(0);
  const inFlightRef = useRef<{ date: string; promise: Promise<string> } | null>(
    null,
  );
  const lastLoadKeyRef = useRef<string | null>(null);

  const runGenerate = useCallback(
    async (totals: DailyTotals, token: number) => {
      const isStale = () => token !== tokenRef.current;
      const currentProfile = profileRef.current;
      if (isStale() || !currentProfile) return;
      setState({ status: "generating", totals });

      let promise =
        inFlightRef.current?.date === date
          ? inFlightRef.current.promise
          : null;
      if (!promise) {
        const p = (async () => {
          const text = await generateDayReport(
            date,
            totals,
            currentProfile,
            apiKeyRef.current ?? "",
          );
          await dayReportRepo.save({ date, reportText: text });
          return text;
        })();
        inFlightRef.current = { date, promise: p };
        p.catch(() => {}).finally(() => {
          if (inFlightRef.current?.promise === p) inFlightRef.current = null;
        });
        promise = p;
      }

      try {
        const reportText = await promise;
        if (!isStale()) setState({ status: "ready", totals, reportText });
      } catch {
        // Fallback (§9): nunca se bloquea ver los números crudos por un
        // fallo de la IA — el estado "error" igual trae `totals` para que
        // la pantalla los muestre, más un botón de reintentar.
        if (!isStale()) setState({ status: "error", totals });
      }
    },
    [date],
  );

  const load = useCallback(async () => {
    const token = ++tokenRef.current;
    const isStale = () => token !== tokenRef.current;
    setState({ status: "loading" });

    const dayMeals = await mealLogRepo.getByDate(date);
    if (isStale()) return;
    const completeMeals = dayMeals.filter(
      (m) => m.analysisStatus === "complete",
    );

    if (completeMeals.length === 0) {
      setState({ status: "empty" });
      return;
    }

    const totals = computeMealTotals(completeMeals);
    const currentProfile = profileRef.current;

    if (!currentProfile || !currentProfile.dailyCalorieTarget) {
      setState({ status: "no-profile", totals });
      return;
    }

    const cached = await dayReportRepo.get(date);
    if (isStale()) return;
    if (cached) {
      setState({ status: "ready", totals, reportText: cached.reportText });
      return;
    }

    // Fix M3: sin API key no tiene sentido intentar (ni ofrecer reintentar)
    // — estado propio con link a Ajustes. Un reporte ya cacheado sí se
    // muestra aunque la key se haya borrado después (chequeo de arriba).
    if (!apiKeyRef.current) {
      setState({ status: "no-api-key", totals });
      return;
    }

    await runGenerate(totals, token);
  }, [date, runGenerate]);

  const loadKey = `${date}|${profile?.updatedAt ?? "none"}|${apiKey ?? ""}|${refreshNonce}`;
  useEffect(() => {
    if (profileLoading || apiKeyLoading) return;
    if (lastLoadKeyRef.current === loadKey) return;
    lastLoadKeyRef.current = loadKey;
    load();
  }, [profileLoading, apiKeyLoading, loadKey, load]);

  // Para el foco de la pantalla al VOLVER (no al montar): relee perfil y
  // API key (M3: si se configuró en Ajustes, se toma sin remontar) y fuerza
  // una sola recarga cuando terminan, vía refreshNonce.
  const refresh = useCallback(() => {
    reloadProfile();
    reloadApiKey();
    setRefreshNonce((n) => n + 1);
  }, [reloadProfile, reloadApiKey]);

  const retryGenerate = useCallback(() => {
    if (state.status !== "error") return;
    const token = ++tokenRef.current;
    runGenerate(state.totals, token);
  }, [state, runGenerate]);

  return { state, retryGenerate, refresh };
}
