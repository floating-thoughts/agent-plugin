export const PRICES: Record<string, any> = {
  "source": "https://platform.claude.com/docs/en/about-claude/pricing",
  "checked": "2026-11-09",
  "unit": "USD per million tokens",
  "note": "Public list prices. Models are matched by id prefix, most specific first.",
  "gemini_note": "Google's standard paid tier for text, https://aistudio.google.com/docs/pricing, checked 2026-12-22. gemini-3.8-flash: the prices from 2027-01-01 on; until then it costs half, so its savings are understated, never overstated.",
  "cache_write_5m": 1.25,
  "cache_write_1h": 2.0,
  "fast": {
    "multiplier": 2.0
  },
  "models": [
    {
      "prefix": "claude-fable-5-2",
      "input": 8.0,
      "output": 40.0,
      "cache_read": 0.2
    },
    {
      "prefix": "claude-mythos-5-2",
      "input": 8.0,
      "output": 40.0,
      "cache_read": 0.2
    },
    {
      "prefix": "claude-fable-5-1",
      "input": 10.0,
      "output": 50.0,
      "cache_read": 0.25
    },
    {
      "prefix": "claude-mythos-5-1",
      "input": 10.0,
      "output": 50.0,
      "cache_read": 0.25
    },
    {
      "prefix": "claude-fable-5",
      "input": 10.0,
      "output": 50.0,
      "cache_read": 1.0
    },
    {
      "prefix": "claude-mythos-5",
      "input": 10.0,
      "output": 50.0,
      "cache_read": 1.0
    },
    {
      "prefix": "claude-opus-5-5",
      "input": 4.0,
      "output": 20.0,
      "cache_read": 0.2
    },
    {
      "prefix": "claude-opus-5",
      "input": 5.0,
      "output": 25.0,
      "cache_read": 0.5
    },
    {
      "prefix": "claude-opus-4-8",
      "input": 5.0,
      "output": 25.0,
      "cache_read": 0.5
    },
    {
      "prefix": "claude-opus-4-7",
      "input": 5.0,
      "output": 25.0,
      "cache_read": 0.5
    },
    {
      "prefix": "claude-opus-4-6",
      "input": 5.0,
      "output": 25.0,
      "cache_read": 0.5
    },
    {
      "prefix": "claude-opus-4-5",
      "input": 5.0,
      "output": 25.0,
      "cache_read": 0.5
    },
    {
      "prefix": "claude-opus-4-1",
      "input": 15.0,
      "output": 75.0,
      "cache_read": 1.5
    },
    {
      "prefix": "claude-opus-4",
      "input": 15.0,
      "output": 75.0,
      "cache_read": 1.5
    },
    {
      "prefix": "claude-sonnet-5-5",
      "input": 2.0,
      "output": 10.0,
      "cache_read": 0.1
    },
    {
      "prefix": "claude-sonnet-5",
      "input": 2.0,
      "output": 10.0,
      "cache_read": 0.2
    },
    {
      "prefix": "claude-sonnet-4-6",
      "input": 3.0,
      "output": 15.0,
      "cache_read": 0.3
    },
    {
      "prefix": "claude-sonnet-4-5",
      "input": 3.0,
      "output": 15.0,
      "cache_read": 0.3
    },
    {
      "prefix": "claude-sonnet-4",
      "input": 3.0,
      "output": 15.0,
      "cache_read": 0.3
    },
    {
      "prefix": "claude-3-7-sonnet",
      "input": 3.0,
      "output": 15.0,
      "cache_read": 0.3
    },
    {
      "prefix": "claude-haiku-5-5",
      "input": 0.1,
      "output": 0.5,
      "cache_read": 0.01
    },
    {
      "prefix": "claude-haiku-4-5",
      "input": 1.0,
      "output": 5.0,
      "cache_read": 0.1
    },
    {
      "prefix": "claude-3-5-haiku",
      "input": 0.8,
      "output": 4.0,
      "cache_read": 0.08
    },
    {
      "prefix": "gemini-4-neon",
      "input": 3.0,
      "output": 15.0,
      "cache_read": 0.15
    },
    {
      "prefix": "gemini-3.8-flash",
      "input": 1.5,
      "output": 7.5,
      "cache_read": 0.15
    },
    {
      "prefix": "gemini-3.1-flash-lite",
      "input": 0.25,
      "output": 1.5,
      "cache_read": 0.025
    }
  ],
  "long_prompt": [
    {
      "prefix": "claude-haiku-5-5",
      "over": 100000,
      "input": 0.5,
      "output": 2.5,
      "cache_read": 0.05
    }
  ],
  "plans": {
    "tiers": [
      {
        "key": "max_20x",
        "name": "Max 20x",
        "monthly_usd": 200.0
      },
      {
        "key": "max_5x",
        "name": "Max 5x",
        "monthly_usd": 100.0
      },
      {
        "key": "claude_max",
        "name": "Max",
        "monthly_usd": 100.0
      },
      {
        "key": "pro",
        "name": "Pro",
        "monthly_usd": 20.0
      }
    ]
  },
  "openai": {
    "gpt-6.3-astra": {
      "input": 8.0,
      "cached_input": 0.4,
      "output": 40.0,
      "cache_write_30m": 10.0,
      "cache_write_12h": 20.0,
      "long_context": [
        {
          "over": 272000,
          "input": 16.0,
          "cached_input": 0.8,
          "output": 60.0,
          "cache_write_30m": 20.0,
          "cache_write_12h": 40.0
        }
      ]
    },
    "gpt-6.2-astra": {
      "input": 8.0,
      "cached_input": 0.4,
      "output": 40.0,
      "cache_write_30m": 10.0,
      "cache_write_12h": 20.0,
      "long_context": [
        {
          "over": 272000,
          "input": 16.0,
          "cached_input": 0.8,
          "output": 60.0,
          "cache_write_30m": 20.0,
          "cache_write_12h": 40.0
        }
      ]
    },
    "gpt-6-astra": {
      "input": 10.0,
      "cached_input": 1.0,
      "output": 50.0,
      "cache_write_30m": 12.5,
      "cache_write_12h": 25.0,
      "long_context": [
        {
          "over": 272000,
          "input": 20.0,
          "cached_input": 2.0,
          "output": 75.0,
          "cache_write_30m": 25.0,
          "cache_write_12h": 50.0
        }
      ]
    },
    "gpt-6.2-sol": {
      "input": 2.0,
      "cached_input": 0.1,
      "output": 10.0,
      "cache_write_30m": 2.5,
      "cache_write_12h": 5.0,
      "long_context": [
        {
          "over": 272000,
          "input": 4.0,
          "cached_input": 0.2,
          "output": 15.0,
          "cache_write_30m": 5.0,
          "cache_write_12h": 10.0
        }
      ]
    },
    "gpt-6.1-sol": {
      "input": 2.0,
      "cached_input": 0.1,
      "output": 10.0,
      "cache_write_30m": 2.5,
      "cache_write_12h": 5.0,
      "long_context": [
        {
          "over": 272000,
          "input": 4.0,
          "cached_input": 0.2,
          "output": 15.0,
          "cache_write_30m": 5.0,
          "cache_write_12h": 10.0
        }
      ]
    },
    "gpt-6-sol": {
      "input": 2.0,
      "cached_input": 0.2,
      "output": 10.0,
      "cache_write_30m": 2.5,
      "cache_write_12h": 5.0,
      "long_context": [
        {
          "over": 272000,
          "input": 4.0,
          "cached_input": 0.4,
          "output": 15.0,
          "cache_write_30m": 5.0,
          "cache_write_12h": 10.0
        }
      ]
    },
    "gpt-6.1-terra": {
      "input": 1.0,
      "cached_input": 0.05,
      "output": 5.0,
      "cache_write_30m": 1.25,
      "cache_write_12h": 2.5,
      "long_context": [
        {
          "over": 272000,
          "input": 2.0,
          "cached_input": 0.1,
          "output": 7.5,
          "cache_write_30m": 2.5,
          "cache_write_12h": 5.0
        }
      ]
    },
    "gpt-6-luna": {
      "input": 0.1,
      "cached_input": 0.01,
      "output": 0.5,
      "cache_write_30m": 0.125,
      "cache_write_12h": 0.25,
      "long_context": [
        {
          "over": 272000,
          "input": 0.2,
          "cached_input": 0.02,
          "output": 0.75,
          "cache_write_30m": 0.25,
          "cache_write_12h": 0.5
        }
      ]
    },
    "gpt-5.6-sol": {
      "input": 5.0,
      "cached_input": 0.5,
      "output": 30.0
    },
    "gpt-5.6-terra": {
      "input": 2.0,
      "cached_input": 0.2,
      "output": 12.0
    },
    "gpt-5.6-luna": {
      "input": 0.2,
      "cached_input": 0.02,
      "output": 1.2
    },
    "gpt-5.6-cyber": {
      "input": 12.5,
      "cached_input": 1.25,
      "output": 75.0
    },
    "gpt-5.5": {
      "input": 5.0,
      "cached_input": 0.5,
      "output": 30.0
    },
    "gpt-5.5-pro": {
      "input": 30.0,
      "cached_input": null,
      "output": 180.0
    },
    "gpt-5.5-cyber": {
      "input": 12.5,
      "cached_input": 1.25,
      "output": 75.0
    },
    "gpt-5.4": {
      "input": 2.5,
      "cached_input": 0.25,
      "output": 15.0
    },
    "gpt-5.4-pro": {
      "input": 30.0,
      "cached_input": null,
      "output": 180.0
    },
    "gpt-5.4-mini": {
      "input": 0.75,
      "cached_input": 0.075,
      "output": 4.5
    },
    "gpt-5.4-nano": {
      "input": 0.2,
      "cached_input": 0.02,
      "output": 1.25
    },
    "gpt-5.3-codex": {
      "input": 1.75,
      "cached_input": 0.175,
      "output": 14.0
    },
    "gpt-5.2": {
      "input": 1.75,
      "cached_input": 0.175,
      "output": 14.0
    },
    "gpt-5.2-pro": {
      "input": 21.0,
      "cached_input": null,
      "output": 168.0
    },
    "gpt-5.1": {
      "input": 1.25,
      "cached_input": 0.125,
      "output": 10.0
    },
    "gpt-5": {
      "input": 1.25,
      "cached_input": 0.125,
      "output": 10.0
    },
    "gpt-5-mini": {
      "input": 0.25,
      "cached_input": 0.025,
      "output": 2.0
    },
    "gpt-5-nano": {
      "input": 0.05,
      "cached_input": 0.005,
      "output": 0.4
    },
    "gpt-5-pro": {
      "input": 15.0,
      "cached_input": null,
      "output": 120.0
    }
  }
}
