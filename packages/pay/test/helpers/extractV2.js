// Extract v2 seller facts, copied verbatim from Root's ROOT-EXTRACT-V2-LOCAL-PROFILE-FACTS-20261029.json
// (existing receipts only, no live call). Tests use them to cross-check the pinned profile hashes.
export const EXTRACT_V2_INPUT_SCHEMA = {
  "type": "object",
  "properties": {
    "url": {
      "type": "string",
      "format": "uri",
      "maxLength": 2048,
      "description": "Absolute public http(s) URL"
    },
    "request_id": {
      "type": "string",
      "description": "Optional idempotency key; also accepted as X-IDEMPOTENCY-KEY"
    }
  },
  "required": [
    "url"
  ],
  "additionalProperties": false
};
export const EXTRACT_V2_OUTPUT_SCHEMA = {
  "type": "object",
  "properties": {
    "url": {
      "type": "string"
    },
    "final_url": {
      "type": [
        "string",
        "null"
      ],
      "description": "Provider-reported observed URL when supplied; null otherwise"
    },
    "title": {
      "type": [
        "string",
        "null"
      ],
      "maxLength": 4096
    },
    "markdown": {
      "type": "string",
      "maxLength": 200000
    },
    "truncated": {
      "type": "boolean"
    },
    "status_code": {
      "type": "integer"
    },
    "engine": {
      "type": "string",
      "enum": [
        "firecrawl"
      ]
    },
    "source_authority": {
      "type": "string",
      "enum": [
        "provider_reported"
      ]
    },
    "fetched_at": {
      "type": "string",
      "format": "date-time"
    }
  },
  "required": [
    "url",
    "final_url",
    "title",
    "markdown",
    "truncated",
    "status_code",
    "engine",
    "source_authority",
    "fetched_at"
  ]
};
export const EXTRACT_V2 = Object.freeze({
  agentId: '9993', registry: '0x8004a169fb4a3325136eb29fa0ceb6d2e539a432',
  agentDocId: '42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993',
  serviceDocId: '42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993_46380e4d',
  origin: 'https://agents.aigora.org', url: 'https://agents.aigora.org/extract',
  inputSha256: '8873a29546a1a0fb26f4c15b2bb3ea0032837ceecdb0f2100d74514ad33502c9', outputSha256: '803a06daa69d5682c22d644812394c4141fd91723290addd46c3cec97d3a1b92',
  amount: '10000', payTo: '0x9478B729d8FE37575fE79FDe6259e0179a839d15', selfAgentId: '197',
  selfRegistry: '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944',
});
