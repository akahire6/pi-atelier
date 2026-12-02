import * as l10n from "@vscode/l10n";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { usePlatform } from "../platform";
import { Banner, Button } from "../ui";

interface BoundaryProps {
  region: string;
  onError(error: Error, info: ErrorInfo): void;
  onCopy(details: string): void;
  children?: ReactNode;
}

interface BoundaryState {
  error: Error | null;
  details: string;
}

class Boundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null, details: "" };

  static getDerivedStateFromError(error: Error): Partial<BoundaryState> {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const details = `[${this.props.region}] ${error.stack ?? error.message}\n${info.componentStack ?? ""}`;
    this.setState({ details });
    this.props.onError(error, info);
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <Banner
        tone="error"
        live="alert"
        className="pia-app__crash"
        title={l10n.t("This part of the view stopped working.")}
        actions={
          <>
            <Button size="sm" variant="primary" onClick={() => this.setState({ error: null, details: "" })}>
              {l10n.t("Try again")}
            </Button>
            <Button size="sm" onClick={() => this.props.onCopy(this.state.details)}>
              {l10n.t("Copy details")}
            </Button>
          </>
        }
      >
        {l10n.t("The rest of the chat keeps working. The error was written to the Pi Atelier log.")}
      </Banner>
    );
  }
}

/**
 * Catches render errors of one region (header, transcript, dock, composer, footer) so a bug in one lane does not
 * blank the whole chat. The error goes to the extension's log.
 */
export function RegionBoundary({ region, children }: { region: string; children?: ReactNode }) {
  const platform = usePlatform();
  return (
    <Boundary
      region={region}
      onError={(error, info) =>
        platform.log(
          "error",
          `render error in ${region}: ${error.stack ?? error.message}\n${info.componentStack ?? ""}`,
        )
      }
      onCopy={(details) => platform.send({ kind: "copy", text: details })}
    >
      {children}
    </Boundary>
  );
}
