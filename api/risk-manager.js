// Deterministic pre-trade risk gate shared by broker adapters and HTTP routes.

function configuredMaxQuantity(env) {
  const raw = env.MAX_ORDER_QTY ?? "1";
  // Reject partial numeric strings ("5shares", "2.5") rather than silently
  // interpreting their integer prefix as an approved exposure limit.
  if (!/^[0-9]+$/.test(String(raw))) return 1;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? Math.min(100, Math.max(1, parsed)) : 1;
}

function configuredMaxNotional(env) {
  if (env.MAX_ORDER_NOTIONAL === undefined) return 5000;
  const parsed = Number(env.MAX_ORDER_NOTIONAL);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function getRiskLimits(env = process.env) {
  return {
    killSwitch: env.TRADE_KILL_SWITCH === "true",
    liveExecutionEnabled:
      env.TRADE_EXECUTION_ENABLED === "true" &&
      env.TRADE_EXECUTION_MODE === "live" &&
      env.TRADEMIND_ENABLE_LIVE_TRADING === "true" &&
      env.TRADEMIND_LIVE_TRADING_ACK === "I_UNDERSTAND_LIVE_ORDERS",
    maxOrderQuantity: configuredMaxQuantity(env),
    maxOrderNotional: configuredMaxNotional(env)
  };
}

export function validateOrderRisk(
  { quantity, price, orderType = "MARKET" },
  { live = false, env = process.env } = {}
) {
  const limits = getRiskLimits(env);

  if (limits.killSwitch) return "Trading kill switch is active";
  if (quantity !== undefined &&
      (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > limits.maxOrderQuantity)) {
    return `Quantity must be between 1 and ${limits.maxOrderQuantity}`;
  }

  if (price !== undefined && (!Number.isFinite(price) || price <= 0)) {
    return "Price must be a positive finite number";
  }

  if (!live) return null;
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    return "Live order quantity is required";
  }
  if (orderType !== "LIMIT") {
    return "Live execution is restricted to LIMIT orders until market-price exposure checks are available";
  }
  if (!limits.liveExecutionEnabled) {
    return "Live execution requires all explicit mode, enablement and operator acknowledgement flags";
  }
  if (!Number.isFinite(price) || price <= 0) {
    return "Live LIMIT orders require a positive limit price";
  }
  if (limits.maxOrderNotional <= 0) {
    return "Configured maximum order notional must be a positive finite value";
  }

  const notional = quantity * price;
  if (!Number.isFinite(notional) || notional > limits.maxOrderNotional) {
    return `Order notional exceeds the configured limit of ${limits.maxOrderNotional}`;
  }
  return null;
}
