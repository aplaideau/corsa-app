"use strict";
// Surveillance de la charge, en plus de la limite de psacc (qui reste en place) :
// 1. au branchement : si la charge ne démarre pas ou s'arrête tout de suite sous la limite
//    (voiture restée en « charge différée » après une charge limitée), on la relance ;
// 2. près de la limite : on réveille la voiture pour avoir un niveau frais ;
// 3. à la limite : on arrête la charge et on vérifie, avec 3 tentatives au plus ;
// 4. en cas d'échec : notification « Problème de charge » (même pendant une location).
const fs = require("fs");

const START_WINDOW_MS = 20 * 60000; // relances possibles pendant 20 min après le branchement
const START_GRACE_MS = 2 * 60000; // la voiture a 2 min pour démarrer d'elle-même
const RETRY_MS = 3 * 60000;
const MAX_TRIES = 3;
const WAKE_EVERY_MS = 4 * 60000;
const MAX_WAKES = 15; // par session de charge
const DEFAULT_RATE = 0.25; // %/min ≈ borne AC 7 kW

function startChargeGuard({ getStatus, getVin, psacc, notifier, statePath, intervalMs = 60000, now = () => Date.now(), log = console }) {
  const load = () => { try { return JSON.parse(fs.readFileSync(statePath, "utf8")); } catch (e) { return {}; } };
  const save = (st) => fs.writeFileSync(statePath, JSON.stringify(st));
  let st = load();

  const command = async (path) => {
    const vin = await getVin();
    await psacc(path.replace("{vin}", encodeURIComponent(vin)));
  };

  async function tick() {
    let v;
    try { v = await getStatus(); } catch (e) { return; }
    const t = now();
    const dataMs = v.updatedAt ? new Date(String(v.updatedAt).replace(" ", "T")).getTime() : NaN;
    const fresh = (since) => Number.isFinite(dataMs) && dataMs > (since || 0) + 20000;

    if (!v.plugged) {
      if (st.plugged) log.log("charge-guard: câble débranché");
      st = { plugged: false };
      return save(st);
    }
    if (!st.plugged) {
      st = { plugged: true, pluggedAt: t, tries: 0, stops: 0, wakes: 0 };
      log.log(`charge-guard: branchée à ${v.level} %`);
    }
    if (v.fast) return save(st); // borne rapide : rien à faire

    const limit = v.threshold && v.threshold < 100 ? v.threshold : 100;
    const charging = v.chargeStatus === "InProgress";

    // --- 1. démarrage
    if (!charging && v.level < limit - 1) {
      const inWindow = t - st.pluggedAt < START_WINDOW_MS;
      if (inWindow && t - st.pluggedAt >= START_GRACE_MS && st.tries < MAX_TRIES
          && (!st.lastTry || (t - st.lastTry >= RETRY_MS && fresh(st.lastTry)))) {
        st.tries += 1;
        st.lastTry = t;
        log.log(`charge-guard: pas de charge à ${v.level} % (${v.chargeStatus}), relance ${st.tries}/${MAX_TRIES}`);
        await command("/charge_now/{vin}/1").catch((e) => log.log(`charge-guard: relance refusée (${e.message})`));
      } else if (st.tries >= MAX_TRIES && !st.startFailed && t - st.lastTry >= RETRY_MS) {
        st.startFailed = true;
        await notifier.notify("charge_problem", "La charge n'a pas démarré",
          `Batterie à ${v.level} % : la voiture ne charge pas malgré ${MAX_TRIES} relances. Vérifie la borne et le câble.`, { tag: "charge-problem" });
      }
    }
    if (charging && !st.started) st.started = true;

    // --- 2 et 3. limite
    if (charging && limit < 100) {
      if (Number.isFinite(dataMs) && (!st.first || dataMs < st.first.at)) st.first = { level: v.level, at: dataMs };
      const mins = st.first ? (dataMs - st.first.at) / 60000 : 0;
      const rate = st.first && v.level - st.first.level >= 2 && mins >= 5 ? (v.level - st.first.level) / mins : DEFAULT_RATE;
      const ageMin = Number.isFinite(dataMs) ? Math.max(0, (t - dataMs) / 60000) : 0;
      const estimate = v.level + rate * ageMin;

      if (v.level >= limit) {
        if (st.stops < MAX_TRIES && (!st.lastStop || (t - st.lastStop >= RETRY_MS && fresh(st.lastStop)))) {
          st.stops += 1;
          st.lastStop = t;
          log.log(`charge-guard: limite atteinte (${v.level} % / ${limit} %), arrêt ${st.stops}/${MAX_TRIES}`);
          await command("/charge_now/{vin}/0").catch((e) => log.log(`charge-guard: arrêt refusé (${e.message})`));
        } else if (st.stops >= MAX_TRIES && !st.stopFailed && t - st.lastStop >= RETRY_MS) {
          st.stopFailed = true;
          await notifier.notify("charge_problem", "Limite non appliquée",
            `La voiture charge encore (${v.level} %) malgré ${MAX_TRIES} demandes d'arrêt à ${limit} %.`, { tag: "charge-problem" });
        }
      } else if (estimate >= limit - 2 && ageMin >= 3 && st.wakes < MAX_WAKES && (!st.lastWake || t - st.lastWake >= WAKE_EVERY_MS)) {
        st.wakes += 1;
        st.lastWake = t;
        log.log(`charge-guard: ≈ ${Math.round(estimate)} % estimés (données de ${Math.round(ageMin)} min), réveil de la voiture`);
        await command("/wakeup/{vin}").catch(() => undefined);
      }
    }
    save(st);
  }

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { log.log(`charge-guard: ${e.message}`); } finally { running = false; }
  }, intervalMs);
  timer.unref && timer.unref();

  return {
    tick,
    // relance en cours après un branchement : la surveillance de charge ne doit pas crier « interrompue »
    handlingStart: () => Boolean(st.plugged && now() - st.pluggedAt < START_WINDOW_MS + RETRY_MS && !st.startFailed),
  };
}

module.exports = { startChargeGuard };
