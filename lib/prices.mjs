// What a reply would cost at Anthropic's list prices for the Claude API, in US
// dollars. Claude Code on a subscription is not billed per token, so this is
// what the same use would cost through the API, not what the user paid.
// Prices are per million tokens: [input, output, 5-minute cache write, 1-hour cache write, cache read].
// The first entry whose name the model id starts with wins, so longer names come first.
const PRICES = [
  ['claude-fable-5-2', [8, 40, 10, 16, 0.2]],
  ['claude-mythos-5-2', [8, 40, 10, 16, 0.2]],
  ['claude-fable-5-1', [10, 50, 12.5, 20, 0.25]],
  ['claude-mythos-5-1', [10, 50, 12.5, 20, 0.25]],
  ['claude-fable-5', [10, 50, 12.5, 20, 1]],
  ['claude-mythos-5', [10, 50, 12.5, 20, 1]],
  ['claude-opus-5-5', [4, 20, 5, 8, 0.2]],
  ['claude-opus-5', [5, 25, 6.25, 10, 0.5]],
  ['claude-opus-4-8', [5, 25, 6.25, 10, 0.5]],
  ['claude-opus-4-7', [5, 25, 6.25, 10, 0.5]],
  ['claude-opus-4-6', [5, 25, 6.25, 10, 0.5]],
  ['claude-opus-4-5', [5, 25, 6.25, 10, 0.5]],
  ['claude-opus-4', [15, 75, 18.75, 30, 1.5]],
  ['claude-sonnet-5-5', [2, 10, 2.5, 4, 0.1]],
  ['claude-sonnet-5', [2, 10, 2.5, 4, 0.2]],
  ['claude-sonnet-4', [3, 15, 3.75, 6, 0.3]],
  ['claude-3-7-sonnet', [3, 15, 3.75, 6, 0.3]],
  ['claude-haiku-5-5', [0.1, 0.5, 0.125, 0.2, 0.01]],
  ['claude-haiku-4-5', [1, 5, 1.25, 2, 0.1]],
  ['claude-3-5-haiku', [0.8, 4, 1, 1.6, 0.08]],
];
// Claude Haiku 5.5 costs five times as much for a prompt over 100K tokens.
const HAIKU_LONG = { model: 'claude-haiku-5-5', over: 100_000, times: 5 };

/** The price row for a model id, or null for one with no known price (such as "<synthetic>"). */
export const priceOf = (model) => PRICES.find(([name]) => String(model || '').startsWith(name))?.[1] || null;

/**
 * Dollars for one reply's `usage`, or null when the model has no known price.
 * Cache writes without a 5-minute/1-hour split are priced as 5-minute writes.
 * Fast mode costs twice the standard price.
 */
export function costOf(model, usage) {
  const price = priceOf(model);
  if (!price || !usage) return null;
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const read = usage.cache_read_input_tokens || 0;
  const written = usage.cache_creation_input_tokens || 0;
  const hour = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens || 0, written);
  const fiveMinutes = written - hour;
  let times = usage.speed === 'fast' ? 2 : 1;
  if (String(model).startsWith(HAIKU_LONG.model) && input + written + read > HAIKU_LONG.over) times *= HAIKU_LONG.times;
  const [inPrice, outPrice, write5m, write1h, readPrice] = price;
  return ((input * inPrice + output * outPrice + fiveMinutes * write5m + hour * write1h + read * readPrice) / 1e6) * times;
}
