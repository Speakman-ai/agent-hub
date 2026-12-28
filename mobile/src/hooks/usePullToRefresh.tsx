import React, { useState } from 'react';
import { RefreshControl } from 'react-native';
import { colors } from '../theme/colors';

/** The `refreshControl` of a list, spinning until `refresh` settles. */
export function usePullToRefresh(refresh: () => Promise<unknown>) {
  const [refreshing, setRefreshing] = useState(false);
  return (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={() => {
        setRefreshing(true);
        void refresh().finally(() => setRefreshing(false));
      }}
      tintColor={colors.gray400}
    />
  );
}
