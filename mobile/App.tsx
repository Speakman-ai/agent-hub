import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  View,
  Animated,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Text,
  Linking,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { NavigationContainer, DefaultTheme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { AppProvider, useApp } from './src/context/AppContext';
import { SidebarContext } from './src/context/SidebarContext';
import ChatScreen from './src/screens/ChatScreen';
import SkillsScreen from './src/screens/SkillsScreen';
import SettingsScreen from './src/screens/SettingsScreen';
import KanbanScreen from './src/screens/KanbanScreen';
import KanbanCardTemplatesScreen from './src/screens/KanbanCardTemplatesScreen';
import DashboardScreen from './src/screens/DashboardScreen';
import DashboardHomeScreen from './src/screens/DashboardHomeScreen';
import HubScreen from './src/screens/HubScreen';
import ChannelsScreen from './src/screens/ChannelsScreen';
import { readShellMode } from './src/utils/simpleShell';
import TodosScreen from './src/screens/TodosScreen';
import NotificationsScreen from './src/screens/NotificationsScreen';
import WikiScreen from './src/screens/WikiScreen';
import NotesScreen from './src/screens/NotesScreen';
import PullRequestsScreen from './src/screens/PullRequestsScreen';
import CustomerSupportScreen from './src/screens/CustomerSupportScreen';
import SupportOverviewScreen from './src/screens/SupportOverviewScreen';
import CalendarScreen from './src/screens/CalendarScreen';
import GmailScreen from './src/screens/GmailScreen';
import SecurityScreen from './src/screens/SecurityScreen';
import SessionChangesScreen from './src/screens/SessionChangesScreen';
import SessionFileScreen from './src/screens/SessionFileScreen';
import DesignsListScreen from './src/screens/DesignsListScreen';
import DesignViewScreen from './src/screens/DesignViewScreen';
import ReleasesScreen from './src/screens/ReleasesScreen';
import NewProjectScreen from './src/screens/NewProjectScreen';
import ImportProjectScreen from './src/screens/ImportProjectScreen';
import ProjectSettingsScreen from './src/screens/ProjectSettingsScreen';
import ProjectAgentsScreen from './src/screens/ProjectAgentsScreen';
import ProjectSecretsScreen from './src/screens/ProjectSecretsScreen';
import DevServerScreen from './src/screens/DevServerScreen';
import RunnersScreen from './src/screens/RunnersScreen';
import StatsScreen from './src/screens/StatsScreen';
import LaunchRunScreen from './src/screens/LaunchRunScreen';
import ProjectCostsScreen from './src/screens/ProjectCostsScreen';
import ProjectSourcesScreen from './src/screens/ProjectSourcesScreen';
import OutreachScreen from './src/screens/OutreachScreen';
import OperationsReportsScreen from './src/screens/OperationsReportsScreen';
import EvidenceLogScreen from './src/screens/EvidenceLogScreen';
import RumSettingsScreen from './src/screens/RumSettingsScreen';
import LogSourcesScreen from './src/screens/LogSourcesScreen';
import LogsScreen from './src/screens/LogsScreen';
import SignalsScreen from './src/screens/SignalsScreen';
import SignalsSettingsScreen from './src/screens/SignalsSettingsScreen';
import ReplaysScreen from './src/screens/ReplaysScreen';
import QaScreen from './src/screens/QaScreen';
import AwsProfilesScreen from './src/screens/AwsProfilesScreen';
import InfrastructureScreen from './src/screens/InfrastructureScreen';
import ReviewerScreen from './src/screens/ReviewerScreen';
import BackgroundAgentsScreen from './src/screens/BackgroundAgentsScreen';
import EpicsScreen from './src/screens/EpicsScreen';
import EpicDetailScreen from './src/screens/EpicDetailScreen';
import RepositoryScreen from './src/screens/RepositoryScreen';
import DeploymentsScreen from './src/screens/DeploymentsScreen';
import InviteAcceptScreen from './src/screens/InviteAcceptScreen';
import DrawerContent from './src/components/DrawerContent';
import SetupWizard from './src/components/SetupWizard';
import LoginScreen from './src/components/LoginScreen';
import { colors } from './src/theme/colors';
import { keepPhoneInPortrait } from './src/utils/screenOrientation';
const Stack = createNativeStackNavigator();
const DRAWER_WIDTH = 280;
function inviteTokenFromUrl(url: any) {
  const match = String(url || '').match(/\/invite\/([^/?#]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
const DarkTheme = {
  ...DefaultTheme,
  dark: true,
  colors: {
    ...DefaultTheme.colors,
    primary: colors.blue600,
    background: colors.gray950,
    card: colors.gray900,
    text: colors.white,
    border: colors.gray800,
    notification: colors.blue600,
  },
};
function AppContent() {
  useEffect(keepPhoneInPortrait, []);
  const sidebarOpenRef = useRef(false);
  const [sidebarVisible, setSidebarVisible] = useState(false);
  const slideAnim = useRef(new Animated.Value(-DRAWER_WIDTH)).current;
  const overlayAnim = useRef(new Animated.Value(0)).current;
  const navigationRef = useRef<any>(null);
  const [inviteToken, setInviteToken] = useState<any>(null);
  const [initialRoute, setInitialRoute] = useState<'Hub' | 'Simple' | null>(null);
  useEffect(() => {
    let live = true;
    void readShellMode().then((mode) => {
      if (live) setInitialRoute(mode === 'simple' ? 'Simple' : 'Hub');
    });
    return () => {
      live = false;
    };
  }, []);
  const {
    setActiveSessionId,
    showAiSignInGuide,
    configReady,
    needsSetup,
    completeSetup,
    needsAuth,
    completeAuth,
    handleSwitchOrg,
    registerNavigator,
  } = useApp();
  const openSidebar = useCallback(() => {
    sidebarOpenRef.current = true;
    setSidebarVisible(true);
    Animated.parallel([
      Animated.timing(slideAnim, {
        toValue: 0,
        duration: 250,
        useNativeDriver: true,
      }),
      Animated.timing(overlayAnim, {
        toValue: 1,
        duration: 250,
        useNativeDriver: true,
      }),
    ]).start();
  }, [slideAnim, overlayAnim]);
  useEffect(() => {
    if (showAiSignInGuide && navigationRef.current?.getCurrentRoute()?.name !== 'Settings') {
      openSidebar();
    }
  }, [showAiSignInGuide, openSidebar]);
  const closeSidebar = useCallback(() => {
    sidebarOpenRef.current = false;
    Animated.parallel([
      Animated.timing(slideAnim, {
        toValue: -DRAWER_WIDTH,
        duration: 200,
        useNativeDriver: true,
      }),
      Animated.timing(overlayAnim, {
        toValue: 0,
        duration: 200,
        useNativeDriver: true,
      }),
    ]).start(() => setSidebarVisible(false));
  }, [slideAnim, overlayAnim]);
  const toggleSidebar = useCallback(() => {
    if (sidebarOpenRef.current) closeSidebar();
    else openSidebar();
  }, [openSidebar, closeSidebar]);
  // Navigation helper for DrawerContent compatibility
  const navigation = useRef({
    navigate: (screen: any, params: any) => {
      closeSidebar();
      setTimeout(() => {
        if (navigationRef.current) {
          navigationRef.current.navigate(screen, params);
        }
      }, 50);
    },
    closeDrawer: () => closeSidebar(),
    getCurrentRoute: () => navigationRef.current?.getCurrentRoute?.() ?? null,
  }).current;
  // Keep closeSidebar reference current
  navigation.closeDrawer = closeSidebar;
  navigation.navigate = (screen: any, params: any) => {
    closeSidebar();
    setTimeout(() => {
      if (navigationRef.current) {
        navigationRef.current.navigate(screen, params);
      }
    }, 50);
  };
  // Hand the AppContext a navigator function so notification-tap handlers
  // (registered inside the context) can open Kanban / Customer Issues. We build a
  // small wrapper instead of exposing the raw navigationRef so taps also
  // close the drawer if it's open (mirrors the DrawerContent `navigate`
  // helper above).
  useEffect(() => {
    if (!registerNavigator) return undefined;
    registerNavigator((screen: any, params: any) => {
      closeSidebar();
      if (navigationRef.current) {
        navigationRef.current.navigate(screen, params);
      }
    });
    return () => registerNavigator(null);
  }, [registerNavigator, closeSidebar]);
  useEffect(() => {
    let mounted = true;
    Linking.getInitialURL()
      .then((url: any) => {
        const token = inviteTokenFromUrl(url);
        if (mounted && token) setInviteToken(token);
      })
      .catch(() => {});
    const sub = Linking.addEventListener('url', ({ url }: any) => {
      const token = inviteTokenFromUrl(url);
      if (token) setInviteToken(token);
    });
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);
  // Show loading screen while config loads from AsyncStorage
  if (!configReady || !initialRoute) {
    return (
      <View style={styles.loadingContainer}>
        <StatusBar style="light" />
        <ActivityIndicator size="large" color={colors.blue600} />
        <Text style={styles.loadingText}>Connecting...</Text>
      </View>
    );
  }
  // First-run: no server URL configured. Show the setup wizard before the
  // main drawer/stack so the user can't end up staring at an empty chat.
  if (needsSetup) {
    return <SetupWizard onComplete={completeSetup} />;
  }
  if (inviteToken) {
    return (
      <InviteAcceptScreen
        route={{ params: { token: inviteToken } }}
        onAccepted={() => {
          setInviteToken(null);
          completeAuth();
        }}
      />
    );
  }
  // Server has auth configured and we don't have a valid JWT — gate on login.
  if (needsAuth) {
    return <LoginScreen onAuthenticated={completeAuth} onSwitchOrg={handleSwitchOrg} />;
  }
  return (
    <SidebarContext.Provider value={{ openSidebar, closeSidebar, toggleSidebar }}>
      <View style={styles.root}>
        <NavigationContainer theme={DarkTheme} ref={navigationRef}>
          <StatusBar style="light" />
          <Stack.Navigator
            initialRouteName={initialRoute}
            screenOptions={{ headerShown: false, animation: 'none' }}
          >
            <Stack.Screen name="Chat" component={ChatScreen} />
            <Stack.Screen name="Hub" component={HubScreen} />
            {/* Channels. The route keeps its stored name so a saved Simple mode opens it. */}
            <Stack.Screen name="Simple" component={ChannelsScreen} />
            <Stack.Screen name="Home" component={DashboardHomeScreen} />
            <Stack.Screen name="Dashboard" component={DashboardScreen} />
            <Stack.Screen name="Todos" component={TodosScreen} />
            <Stack.Screen name="Notifications" component={NotificationsScreen} />
            <Stack.Screen name="Skills" component={SkillsScreen} />
            <Stack.Screen name="Settings" component={SettingsScreen} />
            <Stack.Screen name="Kanban" component={KanbanScreen} />
            <Stack.Screen name="KanbanCardTemplates" component={KanbanCardTemplatesScreen} />
            <Stack.Screen name="Wiki" component={WikiScreen} />
            <Stack.Screen name="Notes" component={NotesScreen} />
            <Stack.Screen name="PullRequests" component={PullRequestsScreen} />
            <Stack.Screen name="CustomerSupport" component={CustomerSupportScreen} />
            <Stack.Screen name="SupportOverview" component={SupportOverviewScreen} />
            <Stack.Screen name="Calendar" component={CalendarScreen} />
            <Stack.Screen name="Gmail" component={GmailScreen} />
            <Stack.Screen name="Security" component={SecurityScreen} />
            <Stack.Screen name="SessionChanges" component={SessionChangesScreen} />
            <Stack.Screen name="SessionFile" component={SessionFileScreen} />
            <Stack.Screen name="Designs" component={DesignsListScreen} />
            <Stack.Screen name="DesignView" component={DesignViewScreen} />
            <Stack.Screen name="Releases" component={ReleasesScreen} />
            <Stack.Screen name="NewProject" component={NewProjectScreen} />
            <Stack.Screen name="ImportProject" component={ImportProjectScreen} />
            <Stack.Screen name="ProjectSettings" component={ProjectSettingsScreen} />
            <Stack.Screen name="ProjectAgents" component={ProjectAgentsScreen} />
            <Stack.Screen name="ProjectSecrets" component={ProjectSecretsScreen} />
            <Stack.Screen name="DevServer" component={DevServerScreen} />
            <Stack.Screen name="Runners" component={RunnersScreen} />
            <Stack.Screen name="Stats" component={StatsScreen} />
            <Stack.Screen name="LaunchRun" component={LaunchRunScreen} />
            <Stack.Screen name="ProjectCosts" component={ProjectCostsScreen} />
            <Stack.Screen name="ProjectSources" component={ProjectSourcesScreen} />
            <Stack.Screen name="Outreach" component={OutreachScreen} />
            <Stack.Screen name="OperationsReports" component={OperationsReportsScreen} />
            <Stack.Screen name="EvidenceLog" component={EvidenceLogScreen} />
            <Stack.Screen name="RumSettings" component={RumSettingsScreen} />
            <Stack.Screen name="LogSources" component={LogSourcesScreen} />
            <Stack.Screen name="Logs" component={LogsScreen} />
            <Stack.Screen name="Signals" component={SignalsScreen} />
            <Stack.Screen name="SignalsSettings" component={SignalsSettingsScreen} />
            <Stack.Screen name="Replays" component={ReplaysScreen} />
            <Stack.Screen name="Qa" component={QaScreen} />
            <Stack.Screen name="AwsProfiles" component={AwsProfilesScreen} />
            <Stack.Screen name="Infrastructure" component={InfrastructureScreen} />
            <Stack.Screen name="Reviewer" component={ReviewerScreen} />
            <Stack.Screen name="BackgroundAgents" component={BackgroundAgentsScreen} />
            <Stack.Screen name="Epics" component={EpicsScreen} />
            <Stack.Screen name="EpicDetail" component={EpicDetailScreen} />
            <Stack.Screen name="Repository" component={RepositoryScreen} />
            <Stack.Screen name="Deployments" component={DeploymentsScreen} />
            <Stack.Screen name="Invite" component={InviteAcceptScreen} />
          </Stack.Navigator>
        </NavigationContainer>

        {/* Overlay + Sidebar rendered when visible */}
        {sidebarVisible && (
          <>
            <Animated.View style={[styles.overlay, { opacity: overlayAnim }]} pointerEvents="auto">
              <TouchableOpacity
                style={StyleSheet.absoluteFill}
                activeOpacity={1}
                onPress={closeSidebar}
              />
            </Animated.View>

            <Animated.View style={[styles.sidebar, { transform: [{ translateX: slideAnim }] }]}>
              <DrawerContent navigation={navigation} />
            </Animated.View>
          </>
        )}
      </View>
    </SidebarContext.Provider>
  );
}
export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <AppProvider>
          <AppContent />
        </AppProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.gray950,
  },
  loadingText: {
    color: colors.gray400,
    marginTop: 12,
    fontSize: 16,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.5)',
    zIndex: 10,
    elevation: 10,
  },
  sidebar: {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    width: DRAWER_WIDTH,
    backgroundColor: colors.gray900,
    zIndex: 20,
    elevation: 20,
  },
});
