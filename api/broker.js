// TradeMind AI - Broker Integration Layer
// Supports: Dhan (sandbox-first), Upstox, Shoonya/Finvasia, Angel One

import { DhanAdapter } from './dhan-adapter.js';
import { validateOrderRisk } from './risk-manager.js';

// ============ DHAN ADAPTER (SANDBOX-FIRST) ============
export class DhanBroker {
  constructor(clientId, accessToken, isSandbox = true) {
    this.adapter = new DhanAdapter(clientId, accessToken, isSandbox);
    this.name = "Dhan";
    this.type = this.adapter.isSandbox ? "Dhan Sandbox" : "Dhan Live";
  }

  async getProfile() {
    if (this.adapter.isSandbox) {
      return { status: "sandbox", clientId: this.adapter.clientId };
    }
    return this.adapter.getProfile();
  }

  async getQuotes(exchange, symbolToken) {
    // The Dhan adapter exposes the singular quote endpoint; keep this
    // compatibility method as an explicit alias rather than calling a
    // nonexistent adapter method.
    return this.adapter.getQuote(exchange, symbolToken);
  }

  async getLTP(exchange, symbolToken) {
    return this.adapter.getLTP(exchange, symbolToken);
  }

  async getCandles(exchange, symbolToken, interval, from, to) {
    if (this.adapter.isSandbox) {
      // Sandbox doesn't have real historical data
      return { candles: [], note: "Historical data not available in sandbox" };
    }
    return this.adapter.getHistoricalCandles(exchange, symbolToken, interval, from, to);
  }

  async placeOrder(params) {
    if (this.adapter.isSandbox) {
      return this.adapter.placeSandboxOrder(params);
    }
    return this.adapter.placeOrder(params);
  }

  async cancelOrder(orderId) {
    return this.adapter.cancelOrder(orderId);
  }

  async getOrders() {
    return this.adapter.getOrderBook();
  }

  async getPositions() {
    return this.adapter.getPositions();
  }

  async getHoldings() {
    return this.adapter.getHoldings();
  }

  async getMargin() {
    return this.adapter.getMargin();
  }

  async getOptionChain() {
    // Do not advertise an adapter capability that is not implemented.
    return {
      available: false,
      error: "OPTION_CHAIN_NOT_IMPLEMENTED",
      message: "Dhan option-chain retrieval is not implemented by this adapter."
    };
  }

  // Helper: Get NSE token for symbol name
  async resolveSymbol(symbolName) {
    return this.adapter.searchSymbol(symbolName);
  }
}

// Trade execution engine with risk management
class ExecutionEngine {
  constructor() {
    this.maxPositionSize = 0.05; // 5% of portfolio per trade
    this.maxLossPerTrade = 0.02; // 2% stop loss
    this.maxDailyLoss = 0.05; // 5% daily loss limit
    this.dailyPnL = 0;
    this.positions = new Map();
  }

  calculatePositionSize(capital, price, riskPercent = 0.02) {
    return Math.floor((capital * riskPercent) / price);
  }

  async execute(signal, broker, capital) {
    if (!Number.isFinite(capital) || capital <= 0) {
      return { rejected: true, reason: 'A positive finite capital value is required' };
    }
    if (!Number.isFinite(signal.price) || signal.price <= 0) {
      return { rejected: true, reason: 'A positive finite order price is required' };
    }

    // The shared risk gate runs before sizing and again on the final quantity.
    // Treat an unknown broker as live unless it explicitly declares sandbox
    // mode. This prevents unclassified adapters from bypassing live limits.
    const explicitlySandbox = broker?.isSandbox === true || broker?.adapter?.isSandbox === true;
    const live = !explicitlySandbox;
    const initialRiskError = validateOrderRisk(
      { quantity: signal.quantity, price: signal.price, orderType: signal.orderType || 'MARKET' },
      { live }
    );
    if (initialRiskError) return { rejected: true, reason: initialRiskError };

    // This is a portfolio-wide release hold, not merely a Dhan adapter guard.
    // Until durable account-scoped exposure reservations and crash-safe broker
    // reconciliation are qualified, no live adapter may receive a mutation.
    if (live) {
      return {
        rejected: true,
        reason: "Live execution is disabled until durable exposure reservations and crash-safe broker reconciliation are production-qualified",
        code: "LIVE_EXECUTION_NOT_RELEASED"
      };
    }

    if (this.dailyPnL < -capital * this.maxDailyLoss) {
      return { rejected: true, reason: 'Daily loss limit reached' };
    }

    let quantity = signal.quantity;
    const positionValue = signal.price * quantity;
    if (positionValue > capital * this.maxPositionSize) {
      quantity = this.calculatePositionSize(capital, signal.price);
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      return { rejected: true, reason: 'Risk-based position size is below one unit' };
    }

    const finalRiskError = validateOrderRisk(
      { quantity, price: signal.price, orderType: signal.orderType || 'MARKET' },
      { live }
    );
    if (finalRiskError) return { rejected: true, reason: finalRiskError };

    const orderIntent = { ...signal, quantity };
    try {
      const order = await broker.placeOrder({
        symbol: orderIntent.symbol,
        side: orderIntent.action === 'BUY' ? 'BUY' : 'SELL',
        type: orderIntent.orderType || 'MARKET',
        quantity: orderIntent.quantity,
        productType: orderIntent.productType || 'CNC',
        price: orderIntent.price,
        triggerPrice: orderIntent.stopLoss,
        exchange: orderIntent.exchange || 'NSE'
      });

      if (!order || order.error || order.success === false) {
        return {
          rejected: true,
          reason: order?.error || 'Broker did not confirm order acceptance',
          code: order?.code
        };
      }

      this.positions.set(orderIntent.symbol, {
        ...orderIntent,
        orderId: order.orderId,
        timestamp: Date.now()
      });

      return { success: true, order };
    } catch (e) {
      return { rejected: true, reason: e.message };
    }
  }

  updateDailyPnL(pnl) {
    this.dailyPnL += pnl;
    if (this.dailyPnL > 0) this.dailyPnL = 0; // Only track losses
  }
}

export { ExecutionEngine };
