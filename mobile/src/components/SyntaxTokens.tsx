import React from 'react';
import { Text } from 'react-native';
import { tokenStyle, type SyntaxToken } from '@shared/codeLanguage';

/**
 * Highlighted code runs as nested Text, colored from the same syntax tokens
 * as chat code blocks and the editor. Plain runs inherit the parent's color.
 */
export default function SyntaxTokens({ tokens }: { tokens: SyntaxToken[] }) {
  return (
    <>
      {tokens.map((token, i) => {
        const style = tokenStyle(token.classes);
        if (!style) return token.text;
        return (
          <Text
            key={i}
            style={{
              color: style.color,
              fontStyle: style.fontStyle === 'italic' ? 'italic' : undefined,
              fontWeight: style.fontStyle === 'bold' ? '600' : undefined,
            }}
          >
            {token.text}
          </Text>
        );
      })}
    </>
  );
}
