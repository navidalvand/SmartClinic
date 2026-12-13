export type Reminder = {
  deliveryId: string;
  // This is an opaque local reference. No direct contact data is needed in mock mode.
  recipientRef: string;
  template: "APPOINTMENT_REMINDER";
  locale: "en";
  variables: Record<string, never>;
  idempotencyKey: string;
};
export type NotificationResult = {
  status: "accepted" | "failed";
  errorCode?: "MOCK_FAILURE";
  providerRef?: string;
};
export interface NotificationProvider {
  send(input: Reminder): Promise<NotificationResult>;
}

// No SMS, webhook, HTTP request or external side effect. Logging occurs only
// after the fenced delivery record commits; never log this method’s input.
export class LoggingNotificationProvider implements NotificationProvider {
  async send(_input: Reminder): Promise<NotificationResult> {
    return { status: "accepted" };
  }

  static recordAccepted(deliveryId: string): void {
    console.info(
      JSON.stringify({
        event: "mock_notification_accepted",
        deliveryId,
        channel: "mock",
        template: "APPOINTMENT_REMINDER",
      }),
    );
  }
}
