import { recordClientMetric } from "../api/clientMetrics.ts";
import { metric } from "../api/clientMetricSchema.ts";
import { Component, type ComponentChildren } from "preact";

export class AppErrorBoundary extends Component<
  {
    children: ComponentChildren;
    fallback?: ComponentChildren;
    scope?: string;
    resetKey?: string;
  },
  { failed: boolean }
> {
  override state = { failed: false };
  static override getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    console.error(
      `${this.props.scope ?? "Application"} rendering failed`,
      error,
    );
    recordClientMetric(metric.renderError);
  }
  override componentDidUpdate(previous: typeof this.props) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey)
      this.setState({ failed: false });
  }
  render() {
    return this.state.failed
      ? (this.props.fallback ?? (
          <div class="loading" role="alert">
            <p>Unable to display CommonRoom. Reload to retry.</p>
          </div>
        ))
      : this.props.children;
  }
}
