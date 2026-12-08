// Service credentials are not account passwords. Keep their text fields (and
// nearby connection fields) out of login autofill and keyboard correction.
export const settingsNoAutofill = {
  autoComplete: "off",
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-form-type": "other",
} as const;
