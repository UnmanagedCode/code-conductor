import path from 'node:path';
import { test } from './harness/fixtures.ts';
import { FIXTURES } from './harness/boot.ts';
import { besideFlow, narrowFlow, touchFlow } from './question-preview.shared.ts';

// Its own cc on the question-preview scenario: QP-ASK raises a card whose options carry a long preview, a short one and none.
test.use({ ccOptions: { server: 'question-preview', scenario: path.join(FIXTURES, 'scenario-question-preview.json') } });

test('desktop: the preview pane sits beside the options, bounded, and focus or Preview switches it without picking', besideFlow);
test('desktop: on a column narrowed to the floor the preview pane stacks below the options', narrowFlow);
test('touch: a tap on Preview opens the preview inside its tile, and scrolling it picks nothing', touchFlow);
