// View settings shared by every row, provided once by MessageList. Rows read this context instead of subscribing to
// the store each (2000 mounted rows would mean 2000 selector calls per delta batch).

import type { Density, UiConfig } from "@shared/protocol/messages";
import { createContext, useContext } from "react";
import { type Formatters, formattersFor } from "../platform";

export interface TranscriptView {
  density: Density;
  thinking: UiConfig["thinking"];
  showPerf: boolean;
  showTimestamps: boolean;
  format: Formatters;
}

export const TranscriptContext = createContext<TranscriptView>({
  density: "standard",
  thinking: "collapsed",
  showPerf: true,
  showTimestamps: false,
  format: formattersFor("en"),
});

export function useTranscriptView(): TranscriptView {
  return useContext(TranscriptContext);
}
