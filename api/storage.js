// TradeMind storage boundary. No fake persistence or fabricated capital is exposed.
export class StorageUnavailableError extends Error {
  constructor(operation) {
    super(`Trade storage is not configured; cannot ${operation}`);
    this.name = "StorageUnavailableError";
    this.code = "TRADE_STORAGE_UNAVAILABLE";
  }
}

export class TradeStorage {
  constructor(adapter = null) {
    this.adapter = adapter;
    this.ready = false;
  }

  async init() {
    this.ready = false;
    if (!this.adapter || typeof this.adapter.init !== "function") return false;
    await this.adapter.init();
    this.ready = true;
    return true;
  }

  _operation(name, args) {
    if (!this.ready || !this.adapter || typeof this.adapter[name] !== "function") {
      throw new StorageUnavailableError(name);
    }
    return this.adapter[name](...args);
  }

  async logTrade(trade) {
    if (!trade || typeof trade !== "object" || Array.isArray(trade)) {
      throw new TypeError("Trade entry must be an object");
    }
    return this._operation("logTrade", [trade]);
  }

  async savePortfolio(portfolio) {
    if (!portfolio || typeof portfolio !== "object" || Array.isArray(portfolio)) {
      throw new TypeError("Portfolio must be an object");
    }
    return this._operation("savePortfolio", [portfolio]);
  }

  async getPortfolio() {
    return this._operation("getPortfolio", []);
  }

  async logSignal(signal) {
    if (!signal || typeof signal !== "object" || Array.isArray(signal)) {
      throw new TypeError("Signal must be an object");
    }
    return this._operation("logSignal", [signal]);
  }

  async getPerformance(days = 30) {
    if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
      throw new RangeError("Performance window must be between 1 and 3650 days");
    }
    return this._operation("getPerformance", [days]);
  }
}

const storage = new TradeStorage();
export { storage };
export default storage;
