import { DomainError } from '../errors.js';
import type { ProductTypePlugin, SkuDefinition } from './plugin.js';

export class ProductRegistry {
  private readonly plugins = new Map<string, ProductTypePlugin>();

  register(plugin: ProductTypePlugin): this {
    if (this.plugins.has(plugin.type)) throw new Error(`Product type already registered: ${plugin.type}`);
    this.plugins.set(plugin.type, plugin);
    return this;
  }

  get(type: string): ProductTypePlugin {
    const p = this.plugins.get(type);
    if (!p) throw new DomainError('invalid_input', `Unknown product type: ${type}`);
    return p;
  }

  sku(type: string, sku: string): SkuDefinition {
    const def = this.get(type).skus.find((s) => s.sku === sku);
    if (!def) throw new DomainError('invalid_input', `Unknown SKU ${sku} for product type ${type}`);
    return def;
  }

  types(): string[] {
    return [...this.plugins.keys()];
  }

  all(): ProductTypePlugin[] {
    return [...this.plugins.values()];
  }
}
