export const API_ENDPOINT = process.env.API_ENDPOINT!;
export const SCHEME = process.env.SCHEME || 'https'; // Default to https
export const CLIENT_API_KEY = process.env.CLIENT_API_KEY!;
export const SERVER_API_KEY = process.env.SERVER_API_KEY!;
export const FEATURE_TAG = 'nodejs';
export const TARGETED_USER_ID = 'bucketeer-nodejs-server-user-id-1';
export const TARGETED_SEGMENT_USER_ID = 'bucketeer-nodejs-server-user-id-2';

export const FEATURE_ID_BOOLEAN = 'feature-nodejs-server-e2e-boolean';
export const FEATURE_ID_STRING = 'feature-nodejs-server-e2e-string';
export const FEATURE_ID_INT = 'feature-nodejs-server-e2e-int';
export const FEATURE_ID_FLOAT = 'feature-nodejs-server-e2e-float';
export const FEATURE_ID_JSON = 'feature-nodejs-server-e2e-json';

// Rule-based segment fixtures.
// See e2e/local_evaluation/evaluation_rule_based_segment.ts for the required
// dashboard configuration.
export const FEATURE_ID_RULE_BASED_SEGMENT = 'feature-nodejs-server-e2e-rule-based-segment';
export const FEATURE_ID_SEGMENT_AND_ATTRIBUTE = 'feature-nodejs-server-e2e-segment-attribute';
export const RULE_BASED_SEGMENT_DEFAULT_VARIATION = 'value-1';
export const RULE_BASED_SEGMENT_MATCHED_VARIATION = 'value-2';
// Uploaded to the segment's user list on the console
export const RULE_BASED_SEGMENT_LISTED_USER_ID = 'bucketeer-nodejs-server-user-id-3';

// Holdout group fixtures.
// See e2e/local_evaluation/holdout.ts for the required dashboard
// configuration.
export const FEATURE_ID_HOLDOUT = 'feature-nodejs-server-e2e-holdout';
// Uploaded to the user list of the segment of the holdout group on the console
export const HOLDOUT_USER_ID = 'bucketeer-nodejs-holdout-user-id-1';

export const GOAL_ID = 'goal-nodejs-server-e2e-1';
export const GOAL_VALUE = 1.0;
