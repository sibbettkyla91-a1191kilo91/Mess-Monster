/**
 * The whole UI of the separate CAP-4 build (see utils/cap4-probe.ts). It
 * runs the probe once, logs the result line for the runner script, and
 * shows a short summary. Never rendered in the real app.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";
import { Platform, ScrollView, Text } from "react-native";

import { Cap4Report, cap4LogLine, runCap4Probe } from "@/utils/cap4-probe";

export function Cap4ProbeScreen() {
  const [report, setReport] = useState<Cap4Report | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    runCap4Probe(AsyncStorage, {
      os: Platform.OS,
      osVersion: Platform.Version,
      constants: Platform.constants,
    })
      .then((result) => {
        console.log(cap4LogLine(result));
        if (!cancelled) setReport(result);
      })
      .catch((e: unknown) => {
        const text = e instanceof Error ? e.message : String(e);
        console.log(`CAP4_ERROR ${text}`);
        if (!cancelled) setError(text);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 64 }}>
      <Text style={{ fontSize: 20, fontWeight: "600", marginBottom: 12 }}>
        CAP-4 storage test
      </Text>
      {!report && !error ? (
        <Text>Running… this can take a few minutes. Keep the app open.</Text>
      ) : null}
      {error ? <Text>Stopped: {error}</Text> : null}
      {report ? (
        <Text selectable>
          Done. Filled {Math.round(report.capacity.filledBytes / 1024)} KiB (
          {report.capacity.stoppedBy}). Saves intact while full:{" "}
          {String(report.isolation.controlRowsIntact)}. Recovered after freeing
          space: {String(report.recovery.smallWriteAfterFree.ok)}. Cleaned up:{" "}
          {String(report.cleanup.ok)}. You can close this app.
        </Text>
      ) : null}
    </ScrollView>
  );
}
