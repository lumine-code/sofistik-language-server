const DIRECTIVES = new Map([
  ["DEFINE", "DEFINE"],
  ["ENDDEF", "ENDDEF"],
  ["UNDEF", "UNDEF"],
  ["INCLUDE", "INCLUDE"],
  ["IF", "IF"],
  ["ELSE", "ELSE"],
  ["ELSEIF", "ELSEIF"],
  ["ELIF", "ELSEIF"],
  ["ENDIF", "ENDIF"],
]);
const DIRECTIVE_PATTERN = [...DIRECTIVES.keys()].join("|");

function directiveName(word) {
  return DIRECTIVES.get(word.toUpperCase());
}

function spsCommentIndex(text) {
  let quote;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote) {
      if (character === quote) {
        if (text[index + 1] === quote) index++;
        else quote = null;
      }
    } else if (character === "'" || character === '"') quote = character;
    else if (
      (character === "!" && text[index + 1] !== "=") ||
      (character === "$" && text[index + 1] !== "(")
    )
      return index;
  }
  return text.length;
}

module.exports = { DIRECTIVE_PATTERN, directiveName, spsCommentIndex };
