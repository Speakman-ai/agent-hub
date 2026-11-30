import type { Session } from '../../../server/types';
import { renderToStaticMarkup } from 'react-dom/server';
import { serverLabel } from './serverLabel';

export const used = [renderToStaticMarkup, serverLabel] as unknown as Session;
