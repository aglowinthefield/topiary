/** The words that name a card's acceptance criteria, as a regex source. The reviewer reads the criteria under them, and the card view marks their section. */
export const criteriaWords = String.raw`(?:acceptance(?:\s+criteri(?:a|on))?|criteria|done\s+when|definition\s+of\s+done|success\s+criteria)(?:\s*\([^)]*\))?`;
