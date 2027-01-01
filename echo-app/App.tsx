import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import WebView from 'react-native-webview';
import { nativeMapPage } from './src/rawTrack';
import { HOME, MAP, dispatch, installBridge, isMap } from './src/bridge';
import { createTracker } from './src/tracking';

const source = { uri: HOME };
function external(url: string) {
  if (/^https:\/\//.test(url))
    Linking.openURL(url).catch(() => Alert.alert('无法打开链接'));
}

export default function App() {
  const browser = useRef<WebView<object>>(null);
  const current = useRef(HOME);
  const [url, setUrl] = useState(HOME);
  const [mapSource, setMapSource] = useState<{
    html: string;
    baseUrl: string;
  } | null>(null);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const tracker = useRef<ReturnType<typeof createTracker> | null>(null);

  const onMap = isMap(url);
  useEffect(() => {
    if (!onMap) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(MAP, { signal: controller.signal });
        if (!response.ok || response.url !== MAP)
          throw new Error('地图地址或响应异常');
        const html = nativeMapPage(await response.text());
        if (!controller.signal.aborted) setMapSource({ html, baseUrl: MAP });
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn(error);
          setFailed(true);
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [onMap]);

  const back = useCallback(() => {
    if (current.current === HOME || current.current === HOME + 'index.html')
      return false;
    const leave = () => {
      tracker.current?.reset();
      current.current = HOME;
      setMapSource(null);
      setUrl(HOME);
      setRevision((r) => r + 1);
    };
    if (isMap(current.current)) {
      Alert.alert('返回主页？', '离开会停止定位，尚未保存的路线会丢失。', [
        { text: '留在地图', style: 'cancel' },
        { text: '返回主页', style: 'destructive', onPress: leave },
      ]);
    } else leave();
    return true;
  }, []);

  useEffect(() => {
    const controller = createTracker((message) => {
      if (isMap(current.current))
        browser.current?.injectJavaScript(dispatch(message));
    }, setStatus);
    tracker.current = controller;
    controller.reset();
    const hardware = BackHandler.addEventListener('hardwareBackPress', back);
    return () => {
      hardware.remove();
      controller.reset();
      tracker.current = null;
    };
  }, [back]);

  return (
    <SafeAreaView style={styles.app}>
      <StatusBar style="light" />
      {url !== HOME && url !== HOME + 'index.html' && (
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            onPress={back}
            style={styles.button}
          >
            <Text style={styles.title}>‹ 主页</Text>
          </Pressable>
          <Text style={styles.status} numberOfLines={1}>
            {status}
          </Text>
        </View>
      )}
      {failed ? (
        <View style={styles.error}>
          <Text style={styles.title}>暂时无法加载页面，请检查网络</Text>
          <Pressable
            style={styles.button}
            onPress={() => {
              current.current = HOME;
              setMapSource(null);
              setUrl(HOME);
              setFailed(false);
            }}
          >
            <Text style={styles.status}>重新打开主页</Text>
          </Pressable>
        </View>
      ) : onMap && !mapSource ? (
        <View style={styles.error}>
          <ActivityIndicator size="large" color="#67efd0" />
        </View>
      ) : (
        <WebView<object>
          key={revision}
          ref={browser}
          source={onMap && mapSource ? mapSource : source}
          style={styles.app}
          originWhitelist={['*']}
          javaScriptEnabled
          domStorageEnabled
          geolocationEnabled={false}
          allowFileAccess={false}
          injectedJavaScriptBeforeContentLoaded={installBridge}
          injectedJavaScript={installBridge}
          onShouldStartLoadWithRequest={(request) => {
            if (!onMap && isMap(request.url)) {
              current.current = MAP;
              setUrl(MAP);
              return false;
            }
            if (request.url.startsWith(HOME)) return true;
            external(request.url);
            return false;
          }}
          onOpenWindow={(event) => external(event.nativeEvent.targetUrl)}
          onLoadStart={({ nativeEvent }) => {
            tracker.current?.reset();
            current.current = nativeEvent.url;
            setUrl(nativeEvent.url);
          }}
          onMessage={({ nativeEvent }) => {
            // Modern Android WebView reports just the sender origin, iOS the full URL.
            if (
              isMap(current.current) &&
              (isMap(nativeEvent.url) ||
                nativeEvent.url.replace(/\/$/, '') ===
                  'https://echo121-owo.github.io')
            )
              tracker.current?.receive(nativeEvent.data);
          }}
          onError={() => {
            tracker.current?.reset();
            setFailed(true);
          }}
          onRenderProcessGone={() => {
            tracker.current?.reset();
            setFailed(true);
          }}
          onContentProcessDidTerminate={() => {
            tracker.current?.reset();
            setFailed(true);
          }}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  app: { flex: 1, backgroundColor: '#102638' },
  bar: { flexDirection: 'row', alignItems: 'center', paddingRight: 16 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  title: { color: '#fff', fontSize: 16, fontWeight: '600' },
  status: { color: '#67efd0', fontSize: 13, flexShrink: 1 },
  error: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 14 },
});
