export const ORDER_STATUSES = [
  "RESERVED",
  "PAYING",
  "CONFIRMED",
  "CANCELLED",
  "AWAITING_REFUND",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CANCEL_REASONS = [
  "payment_declined",
  "expired",
  "seat_unavailable",
  "seat_limit",
  "sale_failed",
] as const;

export type CancelReason = (typeof CANCEL_REASONS)[number];

export const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  RESERVED: ["PAYING", "CANCELLED"],
  PAYING: ["CONFIRMED", "CANCELLED", "AWAITING_REFUND"],
  AWAITING_REFUND: ["CANCELLED"],
  CONFIRMED: [],
  CANCELLED: [],
};

export const ALLOWED_CANCEL_REASONS: Readonly<Partial<Record<OrderStatus, readonly CancelReason[]>>> = {
  RESERVED: ["expired", "seat_unavailable", "seat_limit"],
  PAYING: ["payment_declined", "expired"],
  AWAITING_REFUND: ["sale_failed"],
};

export class InvalidOrderTransitionError extends Error {
  readonly from: OrderStatus;
  readonly to: OrderStatus;
  readonly code: "forbidden_transition" | "invalid_cancel_reason" | "reservation_expired";

  constructor(
    from: OrderStatus,
    to: OrderStatus,
    code: "forbidden_transition" | "invalid_cancel_reason" | "reservation_expired",
    message: string,
  ) {
    super(message);
    this.name = "InvalidOrderTransitionError";
    this.from = from;
    this.to = to;
    this.code = code;
  }
}

export interface TransitionInput {
  from: OrderStatus;
  to: OrderStatus;
  cancelReason?: CancelReason | null;
  currentHoldUntil?: Date | null;
  now?: Date;
}

export interface ValidatedTransition {
  from: OrderStatus;
  to: OrderStatus;
  cancelReason: CancelReason | null;
  at: Date;
}

export interface ExpirableOrderLike {
  status: OrderStatus;
  cancelReason: CancelReason | null;
  holdUntil: Date | null;
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[status].length === 0;
}

export function isReservationExpired(
  order: Pick<ExpirableOrderLike, "status" | "holdUntil">,
  now: Date = new Date(),
): boolean {
  return (
    order.status === "RESERVED" &&
    order.holdUntil !== null &&
    order.holdUntil.getTime() <= now.getTime()
  );
}

export function resolveEffectiveStatus<T extends ExpirableOrderLike>(
  order: T,
  now: Date = new Date(),
): T {
  if (isReservationExpired(order, now)) {
    return {
      ...order,
      status: "CANCELLED",
      cancelReason: "expired",
    };
  }
  return order;
}

export function validateTransition(input: TransitionInput): ValidatedTransition {
  const { from, to } = input;
  const at = input.now ?? new Date();

  if (!canTransition(from, to)) {
    throw new InvalidOrderTransitionError(
      from,
      to,
      "forbidden_transition",
      `cannot transition order from ${from} to ${to}`,
    );
  }

  if (to === "CANCELLED") {
    const allowedReasons = ALLOWED_CANCEL_REASONS[from] ?? [];
    if (!input.cancelReason || !allowedReasons.includes(input.cancelReason)) {
      throw new InvalidOrderTransitionError(
        from,
        to,
        "invalid_cancel_reason",
        `transition from ${from} to CANCELLED requires cancelReason in [${allowedReasons.join(", ")}]`,
      );
    }
    return { from, to, cancelReason: input.cancelReason, at };
  }

  if (input.cancelReason !== undefined && input.cancelReason !== null) {
    throw new InvalidOrderTransitionError(
      from,
      to,
      "invalid_cancel_reason",
      `cancelReason must not be set when transitioning to ${to}`,
    );
  }

  if (
    from === "RESERVED" &&
    to === "PAYING" &&
    input.currentHoldUntil !== undefined &&
    input.currentHoldUntil !== null &&
    input.currentHoldUntil.getTime() <= at.getTime()
  ) {
    throw new InvalidOrderTransitionError(
      from,
      to,
      "reservation_expired",
      "cannot transition expired RESERVED order to PAYING",
    );
  }

  return { from, to, cancelReason: null, at };
}
