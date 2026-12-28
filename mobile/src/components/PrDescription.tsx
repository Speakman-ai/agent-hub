import React from 'react';
import { Text, type StyleProp, type TextStyle } from 'react-native';
import { colors } from '../theme/colors';
import { qaLinkInProject, type QaLinkTarget } from '../utils/notificationRouting';

const MARKDOWN_LINK = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

/** A pull request's description as written, with its links to QA results to tap. */
export default function PrDescription({
  body,
  projectId,
  onOpenQa,
  style,
}: {
  body: string;
  projectId: string;
  onOpenQa: (link: QaLinkTarget) => void;
  style?: StyleProp<TextStyle>;
}) {
  const parts: React.ReactNode[] = [];
  let end = 0;
  for (const match of body.matchAll(MARKDOWN_LINK)) {
    const link = qaLinkInProject(match[2]!, projectId);
    if (!link) continue;
    parts.push(
      body.slice(end, match.index),
      <Text
        key={match.index}
        accessibilityRole="link"
        style={{ color: colors.blue400 }}
        onPress={() => onOpenQa(link)}
      >
        {match[1]}
      </Text>,
    );
    end = match.index + match[0].length;
  }
  return (
    <Text style={style}>
      {parts}
      {body.slice(end)}
    </Text>
  );
}
