import React from 'react';
import { render, fireEvent, waitFor, act } from '@testing-library/react-native';
import { AccessibilityInfo, Alert, Linking, StyleSheet } from 'react-native';

// --- Mocks ---

const mockTakePictureAsync = jest.fn();
// Tests can suppress the automatic onCameraReady (cameraReadyControl.auto =
// false) and fire it by hand (cameraReadyControl.fire()) to probe the
// pre-ready frame of a freshly (re)mounted camera.
const cameraReadyControl: { auto: boolean; fire: () => void } = {
  auto: true,
  fire: () => {},
};
// Tests can flip this to render the screen with camera permission denied;
// canAskAgain=false models the "denied, iOS won't prompt again" state.
const permissionControl = { granted: true, canAskAgain: true };
const mockRequestPermission = jest.fn();
const mockGetPermission = jest.fn().mockResolvedValue({ granted: true, canAskAgain: true });
jest.mock('expo-camera', () => {
  const { forwardRef, useEffect, useImperativeHandle } = require('react');
  const { View } = require('react-native');
  return {
    CameraView: forwardRef(({ onCameraReady, ...props }: any, ref: any) => {
      useEffect(() => {
        cameraReadyControl.fire = () => onCameraReady?.();
        if (cameraReadyControl.auto) onCameraReady?.();
      }, []);
      useImperativeHandle(ref, () => ({
        takePictureAsync: mockTakePictureAsync,
      }));
      return <View testID="camera-view" {...props} />;
    }),
    useCameraPermissions: () => [
      { granted: permissionControl.granted, canAskAgain: permissionControl.canAskAgain },
      mockRequestPermission,
      mockGetPermission,
    ],
  };
});

jest.mock('react-native-safe-area-context', () => {
  const inset = { top: 0, right: 0, bottom: 0, left: 0 };
  return {
    SafeAreaProvider: ({ children }: any) => children,
    useSafeAreaInsets: () => inset,
  };
});

jest.mock('expo-image-manipulator', () => ({
  manipulateAsync: jest.fn().mockResolvedValue({
    base64: 'mock-base64-image-data',
    uri: 'file://mock-manipulated.jpg',
  }),
  SaveFormat: { JPEG: 'jpeg' },
}));

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
}));

const mockPush = jest.fn();
// Focus control: the camera screen stays mounted under Results/Recents, and
// must not scan from under them. Tests blur/refocus it by hand.
const focusControl = {
  focused: true,
  effect: null as null | (() => void | (() => void)),
  cleanup: null as null | void | (() => void),
  blur() {
    if (typeof this.cleanup === 'function') this.cleanup();
    this.cleanup = null;
    this.focused = false;
  },
  focus() {
    this.focused = true;
    this.cleanup = this.effect?.();
  },
};
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    useRouter: () => ({ push: mockPush }),
    useFocusEffect: (effect: () => void | (() => void)) => {
      useEffect(() => {
        focusControl.effect = effect;
        if (focusControl.focused) focusControl.cleanup = effect();
        return () => {
          if (typeof focusControl.cleanup === 'function') focusControl.cleanup();
          focusControl.cleanup = null;
        };
      }, [effect]);
    },
  };
});

let mockFlowSeq = 0;
jest.mock('../../services/recovery', () => ({
  newRecoveryFlowId: jest.fn(() => `flow-${++mockFlowSeq}`),
  sendRecoveryEvent: jest.fn(() => true),
}));

// Keep APIError real, only mock the async functions
jest.mock('../../services/api', () => {
  const actual = jest.requireActual('../../services/api');
  return {
    ...actual,
    analyzeImage: jest.fn(),
    lookupBarcode: jest.fn(),
    sendFailureBeacon: jest.fn(),
  };
});

jest.mock('../../services/errorReporting', () => ({
  reportError: jest.fn(),
}));
jest.mock('../../services/storage', () => ({
  incrementLifetimeScanCount: jest.fn().mockResolvedValue(1),
  addRecentScan: jest.fn().mockResolvedValue(undefined),
}));

import { AppState } from 'react-native';
import CameraScreen from '../index';
import type { AnalysisResult } from '../../constants/verdicts';
import { analyzeImage, lookupBarcode, sendFailureBeacon, APIError } from '../../services/api';
import { addRecentScan, incrementLifetimeScanCount } from '../../services/storage';
import { sendRecoveryEvent } from '../../services/recovery';
import { reportError } from '../../services/errorReporting';
import * as ImagePicker from 'expo-image-picker';

const mockAnalyzeImage = analyzeImage as jest.MockedFunction<typeof analyzeImage>;
const mockLookupBarcode = lookupBarcode as jest.MockedFunction<typeof lookupBarcode>;
const mockSendRecoveryEvent = sendRecoveryEvent as jest.Mock;
const mockLaunchLibrary = ImagePicker.launchImageLibraryAsync as jest.MockedFunction<
  typeof ImagePicker.launchImageLibraryAsync
>;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockAnalyzeImage.mockReset();
  mockLookupBarcode.mockReset();
  mockLaunchLibrary.mockReset();
  jest.spyOn(console, 'log').mockImplementation();
  jest.spyOn(console, 'warn').mockImplementation();
  mockTakePictureAsync.mockResolvedValue({ uri: 'file://test-photo.jpg' });
  cameraReadyControl.auto = true;
  permissionControl.granted = true;
  permissionControl.canAskAgain = true;
  focusControl.focused = true;
  focusControl.effect = null;
  focusControl.cleanup = null;
  mockFlowSeq = 0;
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('CameraScreen recents integration', () => {
  const SAFE_RESULT = {
    mode: 'label',
    verdict: 'safe',
    flagged_ingredients: [],
    allergen_warnings: [],
    explanation: 'All clear.',
    confidence: 'high',
  };

  it('saves a successful scan to recent history', async () => {
    mockAnalyzeImage.mockResolvedValueOnce(SAFE_RESULT as any);

    const { getByLabelText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalled();
    });
    expect(addRecentScan).toHaveBeenCalledWith(SAFE_RESULT);
  });

  it('has a Recents button that opens the history screen', async () => {
    const { getByLabelText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('View recent scans'));
    });

    expect(mockPush).toHaveBeenCalledWith('/recents');
  });
});

describe('CameraScreen torch toggle', () => {
  it('never pre-sets enableTorch on a freshly remounted camera — waits for onCameraReady', async () => {
    // expo-camera has historically fumbled enableTorch applied at mount time
    // on iOS. The torch must reach the camera as a false→true transition on a
    // live camera (the manual-toggle path), never as a mount-time prop.
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );

    const { getByLabelText, getByText, getByTestId } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });
    await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());

    // The retry remounts the camera; this one never auto-reports ready
    cameraReadyControl.auto = false;
    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight & retry'));
    });

    // Torch requested, but the camera hasn't called back yet → prop must be off
    expect(getByTestId('camera-view').props.enableTorch).toBe(false);

    // Camera reports ready → still off: on-device testing (1.4.0 TestFlight)
    // showed a transition right at onCameraReady is silently dropped while the
    // native session settles — only a later transition lights the LED.
    await act(async () => {
      cameraReadyControl.fire();
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(false);

    // After the settle period the torch flips on — same timing profile as a
    // human reaching for the toggle, the path that provably works.
    await act(async () => {
      jest.advanceTimersByTime(750);
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(true);
  });

  // Pre-release review 2026-07-27 #8: the 2s camera-ready fallback stamps the
  // settle clock when the FALLBACK fires, not when the native session is
  // actually ready. If onCameraReady is merely slow (>2s), the torch was
  // applied against an unsettled session and silently dropped — the exact bug
  // the 1.4.0 settle fix targeted. The late real ready must re-apply the torch
  // as a fresh false→true transition after a full settle window.
  it('re-applies the torch when the real camera-ready arrives after the 2s fallback', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );
    const { getByLabelText, getByText, getByTestId } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });
    await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());

    // Retry with flashlight; the remounted camera is slow — onCameraReady
    // does not fire before the 2s fallback forces readiness
    cameraReadyControl.auto = false;
    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight & retry'));
    });
    await act(async () => {
      jest.advanceTimersByTime(2000); // fallback forces cameraReady
    });
    await act(async () => {
      jest.advanceTimersByTime(750); // settle window measured from the fallback
    });

    // The real ready arrives now — everything applied so far may have been
    // dropped by the unsettled session, so the torch must go through a fresh
    // false→true transition timed from THIS instant
    await act(async () => {
      cameraReadyControl.fire();
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(false);

    await act(async () => {
      jest.advanceTimersByTime(750);
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(true);
  });

  // Issue #50 / PR #52: the close-focus zoom. expo-camera drops a zoom set
  // before the session picks its format and ignores an unchanged prop, so the
  // zoom must reach the camera as a 0→zoom transition after it is ready.
  it('applies the close-focus zoom a settle window after the camera is ready, never at mount', async () => {
    cameraReadyControl.auto = false;
    const { getByTestId } = render(<CameraScreen />);
    expect(getByTestId('camera-view').props.zoom).toBe(0);

    await act(async () => { cameraReadyControl.fire(); });
    expect(getByTestId('camera-view').props.zoom).toBe(0);

    await act(async () => { jest.advanceTimersByTime(750); });
    expect(getByTestId('camera-view').props.zoom).toBeGreaterThan(0);
  });

  // PR #52 grill: the 2s fallback marks the camera ready before a slow native
  // session is. The zoom it applied may have been dropped, and the prop would
  // not change again — the late real ready must drop it and re-apply it.
  it('re-applies the zoom when the real camera-ready arrives after the 2s fallback', async () => {
    cameraReadyControl.auto = false;
    const { getByTestId } = render(<CameraScreen />);

    await act(async () => { jest.advanceTimersByTime(2000); }); // fallback forces cameraReady
    await act(async () => { jest.advanceTimersByTime(750); });
    expect(getByTestId('camera-view').props.zoom).toBeGreaterThan(0);

    await act(async () => { cameraReadyControl.fire(); });
    expect(getByTestId('camera-view').props.zoom).toBe(0);

    await act(async () => { jest.advanceTimersByTime(750); });
    expect(getByTestId('camera-view').props.zoom).toBeGreaterThan(0);
  });

  it('resets the zoom when the camera remounts after a scan', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );
    const { getByLabelText, getByText, getByTestId } = render(<CameraScreen />);
    await act(async () => { jest.advanceTimersByTime(750); });
    expect(getByTestId('camera-view').props.zoom).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });
    await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());

    cameraReadyControl.auto = false;
    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight & retry'));
    });
    expect(getByTestId('camera-view').props.zoom).toBe(0);

    await act(async () => { cameraReadyControl.fire(); });
    await act(async () => { jest.advanceTimersByTime(750); });
    expect(getByTestId('camera-view').props.zoom).toBeGreaterThan(0);
  });

  it('starts with the torch off and toggles it from the overlay button', async () => {
    const { getByLabelText, getByTestId } = render(<CameraScreen />);

    expect(getByTestId('camera-view').props.enableTorch).toBe(false);

    // Let the camera session settle past the window — a manual toggle on a
    // long-running camera must apply immediately, with no settle lag.
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight'));
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(true);

    await act(async () => {
      fireEvent.press(getByLabelText('Turn off flashlight'));
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(false);
  });
});

describe('CameraScreen error flow', () => {
  it('shows the "Couldn\'t read" state screen after a failed OCR scan', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text. Try getting the ingredients or menu in focus.", 'ocr_failed')
    );

    const { getByLabelText, getByText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(getByText("Couldn't read that")).toBeTruthy();
    });
  });

  it('uses the state screen (not Alert) for OCR errors', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );

    const { getByLabelText, getByText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(getByText("Couldn't read that")).toBeTruthy();
    });

    expect(alertSpy).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it('"Turn on flashlight & retry" returns to the camera with the torch on', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );

    const { getByLabelText, getByText, getByTestId, queryByText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(getByText("Couldn't read that")).toBeTruthy();
    });

    // Primary action pre-enables the torch for the retry (dim light is the
    // likeliest cause of an unreadable label)
    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight & retry'));
    });

    // Couldn't-read screen gone, capture controls back
    expect(queryByText("Couldn't read that")).toBeNull();
    expect(getByLabelText('Capture photo of ingredients')).toBeTruthy();

    // Torch reaches the camera after the settle window (see settle test)
    await act(async () => {
      jest.advanceTimersByTime(750);
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(true);
  });

  it('falls back to "Try again" as primary when the torch is already on', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );

    const { getByLabelText, getByText, queryByLabelText } = render(<CameraScreen />);

    // Torch on before scanning
    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight'));
    });

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(getByText("Couldn't read that")).toBeTruthy();
    });

    // Suggesting the flashlight would be nonsense — it's already on
    expect(queryByLabelText('Turn on flashlight & retry')).toBeNull();
    expect(getByLabelText('Try again')).toBeTruthy();
  });

  it('shows the Offline state screen on a network error', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError('Network error. Please check your connection.', 'network')
    );

    const { getByLabelText, getByText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(getByText("You're offline")).toBeTruthy();
    });
  });

  it('keeps the torch state across retakes within a session', async () => {
    mockAnalyzeImage.mockRejectedValue(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );

    const { getByLabelText, getByText, getByTestId } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });
    await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByLabelText('Turn on flashlight & retry'));
    });

    // Second failed capture — torch must still be on when the camera returns
    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });
    await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByLabelText('Try again'));
    });

    await act(async () => {
      jest.advanceTimersByTime(750);
    });
    expect(getByTestId('camera-view').props.enableTorch).toBe(true);
  });

  // Pre-release review 2026-07-27 #7: the couldn't-read screen is shared by
  // camera captures and photo-library picks, but "Turn on flashlight & retry"
  // is a no-op for a blurry screenshot from the library — and it left the torch
  // on afterwards. Library-sourced failures get a plain "Try again" that never
  // touches the torch.
  describe('couldn\'t-read screen for photo-library picks', () => {
    beforeEach(() => {
      mockLaunchLibrary.mockResolvedValue({
        canceled: false,
        assets: [{ uri: 'file://picked.jpg' }],
      } as any);
      mockAnalyzeImage.mockRejectedValue(
        new APIError("Couldn't read the text.", 'ocr_failed')
      );
    });

    it('offers a plain "Try again" instead of the flashlight retry', async () => {
      const { getByLabelText, getByText, queryByLabelText } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());

      expect(queryByLabelText('Turn on flashlight & retry')).toBeNull();
      expect(getByLabelText('Try again')).toBeTruthy();
    });

    it('"Try again" does not turn the torch on', async () => {
      const { getByLabelText, getByText, getByTestId } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());

      await act(async () => {
        fireEvent.press(getByLabelText('Try again'));
      });
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(getByTestId('camera-view').props.enableTorch).toBe(false);
    });

    it('a later camera-capture failure still offers the flashlight retry', async () => {
      const { getByLabelText, getByText } = render(<CameraScreen />);

      // First: a failed library pick
      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());
      await act(async () => {
        fireEvent.press(getByLabelText('Try again'));
      });

      // Then: a failed camera capture — dim light is plausible again
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of ingredients'));
      });
      await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());
      expect(getByLabelText('Turn on flashlight & retry')).toBeTruthy();
    });
  });

  // App Review 2026-09-07 (guideline 5.1.1(iv)): the pre-prompt button must be
  // neutral — "Enable camera" was rejected. Once iOS won't prompt again the
  // gate points at Settings instead of a dead "Continue" tap.
  describe('camera permission gate', () => {
    it('offers a neutral "Continue" that requests the system permission', () => {
      permissionControl.granted = false;
      const { getByLabelText, getByText, queryByLabelText } = render(<CameraScreen />);

      expect(getByText('Camera access')).toBeTruthy();
      expect(queryByLabelText('Enable camera')).toBeNull();
      fireEvent.press(getByLabelText('Continue'));
      expect(mockRequestPermission).toHaveBeenCalledTimes(1);
    });

    it('links to Settings once iOS will no longer show the prompt', () => {
      permissionControl.granted = false;
      permissionControl.canAskAgain = false;
      const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
      const { getByLabelText, getByText, queryByLabelText } = render(<CameraScreen />);

      expect(getByText(/turned off for GlutenOrNot/)).toBeTruthy();
      expect(queryByLabelText('Continue')).toBeNull();
      fireEvent.press(getByLabelText('Open Settings'));
      expect(openSettings).toHaveBeenCalledTimes(1);
      expect(mockRequestPermission).not.toHaveBeenCalled();
      // The library route stays available either way.
      expect(getByLabelText('Choose a photo instead')).toBeTruthy();
      openSettings.mockRestore();
    });
  });

  // Pre-release review 2026-07-27 #3: the permission gate rendered before the
  // isAnalyzing/systemState branches, so a user who denied camera access and
  // scanned via the photo picker saw the frozen permission screen for the whole
  // analysis, and error states were set but never rendered.
  describe('with camera permission denied (photo-picker scans)', () => {
    beforeEach(() => {
      permissionControl.granted = false;
    });

    it('shows the analyzing spinner while a picked photo is processed', async () => {
      mockLaunchLibrary.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file://picked.jpg' }],
      } as any);
      let resolveAnalyze: (r: any) => void = () => {};
      mockAnalyzeImage.mockReturnValueOnce(new Promise((r) => { resolveAnalyze = r; }) as any);

      const { getByLabelText, getByText } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Choose a photo instead'));
      });

      // Honest from t=0: nothing has been read until the upload lands.
      expect(getByText('Uploading photo…')).toBeTruthy();

      await act(async () => {
        resolveAnalyze({
          mode: 'label',
          verdict: 'safe',
          flagged_ingredients: [],
          allergen_warnings: [],
          explanation: 'All clear.',
          confidence: 'high',
        });
      });
    });

    describe('upload progress (plans/weak-signal-upload-2026-08-28.md)', () => {
      // On 2-bar LTE the 500 KB upload is 10–45 s during which the old screen
      // said "Reading ingredients…" and, at 30 s, told the user to cancel and
      // restart the very upload that was about to land.
      function startPickedScan() {
        mockLaunchLibrary.mockResolvedValueOnce({
          canceled: false,
          assets: [{ uri: 'file://picked.jpg' }],
        } as any);
        mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}) as any); // never settles
      }

      function reportProgress(progress: { phase: 'uploading'; pct: number } | { phase: 'reading' }) {
        const onProgress = mockAnalyzeImage.mock.calls[0][2]!;
        act(() => {
          onProgress(progress);
        });
      }

      it('shows the upload percentage, then "Reading ingredients…" once the body is sent', async () => {
        startPickedScan();
        const { getByLabelText, getByText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });

        reportProgress({ phase: 'uploading', pct: 42 });
        expect(getByText('Uploading photo… 42%')).toBeTruthy();

        reportProgress({ phase: 'reading' });
        expect(getByText('Reading ingredients…')).toBeTruthy();
      });

      it('at 30 s while still uploading, says so instead of telling the user to restart', async () => {
        startPickedScan();
        const { getByLabelText, getByText, queryByText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        reportProgress({ phase: 'uploading', pct: 30 });

        act(() => {
          jest.advanceTimersByTime(30000);
        });
        expect(getByText('Slow connection — still uploading. Hang tight or move to better signal.')).toBeTruthy();

        // The upload lands at 35 s. The slow clock must restart with the phase:
        // showing "cancel and try again" the instant a long upload completes
        // would throw away that upload — the /grill finding on the first cut.
        act(() => {
          jest.advanceTimersByTime(5000);
        });
        reportProgress({ phase: 'reading' });
        expect(getByText('Reading ingredients…')).toBeTruthy();
        expect(queryByText(/taking longer than usual/)).toBeNull();

        // A server leg over 20 s is abnormal (estimate 7–13 s) — only then
        // does the reading-phase slow copy appear, and it doesn't prescribe.
        act(() => {
          jest.advanceTimersByTime(19999);
        });
        expect(queryByText(/taking longer than usual/)).toBeNull();
        act(() => {
          jest.advanceTimersByTime(1);
        });
        expect(getByText('Still working — this is taking longer than usual. You can keep waiting, or cancel and try again.')).toBeTruthy();
      });

      it('Cancel during the upload beacons "cancelled" with the wait, and returns to the camera', async () => {
        // Before this, a cancel was an AbortError the screen dropped before
        // Sentry or the beacon — the field incident's two failed attempts left
        // no trace anywhere.
        startPickedScan();
        const { getByLabelText, queryByText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        reportProgress({ phase: 'uploading', pct: 20 });
        act(() => {
          jest.advanceTimersByTime(12000);
        });

        await act(async () => {
          fireEvent.press(getByLabelText('Cancel scan'));
        });

        expect(sendFailureBeacon).toHaveBeenCalledTimes(1);
        const [method, reason, elapsed] = (sendFailureBeacon as jest.Mock).mock.calls[0];
        expect(method).toBe('ocr');
        expect(reason).toBe('cancelled');
        expect(elapsed).toBeGreaterThanOrEqual(12000);
        expect(elapsed).toBeLessThan(13000);
        expect(queryByText(/Uploading photo/)).toBeNull();
      });

      function appStateListener() {
        return (AppState.addEventListener as jest.Mock).mock.calls.find(([evt]) => evt === 'change')![1];
      }

      it('going to the background mid-scan beacons "interrupted" (no elapsed) at that moment — not on resume', async () => {
        // iOS suspends the process seconds after backgrounding. Aborting on
        // *resume* (the old behavior) raced the dead socket's error and the 60 s
        // timer, so the same event could land as network / timeout / interrupted
        // depending on which reached JS first. The transition TO background is
        // deterministic and precedes both. Recording it as `cancelled` would
        // contaminate "the user gave up", and its wall-clock includes time asleep.
        (AppState as any).currentState = 'active';
        startPickedScan();
        const { getByLabelText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        reportProgress({ phase: 'uploading', pct: 50 });

        const onChange = appStateListener();
        await act(async () => {
          onChange('background');
        });
        expect(sendFailureBeacon).toHaveBeenCalledTimes(1);
        expect((sendFailureBeacon as jest.Mock).mock.calls[0]).toEqual(['ocr', 'interrupted']);

        await act(async () => {
          onChange('active');
        });
        expect(sendFailureBeacon).toHaveBeenCalledTimes(1); // resume adds nothing
      });

      it('a transient "inactive" (Notification Center, an incoming call banner) does not kill the scan', async () => {
        (AppState as any).currentState = 'active';
        startPickedScan();
        const { getByLabelText, getByText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        reportProgress({ phase: 'uploading', pct: 50 });

        const onChange = appStateListener();
        await act(async () => {
          onChange('inactive');
          onChange('active');
        });

        expect(sendFailureBeacon).not.toHaveBeenCalled();
        expect(getByText('Uploading photo… 50%')).toBeTruthy(); // still scanning
      });

      it('Cancel while the photo is still being resized still aborts the scan — the request must not go out afterwards', async () => {
        // Between the spinner appearing and the request going out there is a
        // resize+compress step (hundreds of ms on a 12 MP capture). A cancel in
        // that window used to find no controller: nothing aborted, nothing
        // beaconed, and the request went out anyway — then the result screen
        // pushed itself over the camera while the user framed the next shot.
        mockLaunchLibrary.mockResolvedValueOnce({
          canceled: false,
          assets: [{ uri: 'file://picked.jpg' }],
        } as any);
        const ImageManipulator = require('expo-image-manipulator');
        let resolveManipulate: (v: any) => void = () => {};
        (ImageManipulator.manipulateAsync as jest.Mock).mockReturnValueOnce(
          new Promise((r) => {
            resolveManipulate = r;
          })
        );
        // Behave like the real analyzeImage: an already-aborted signal is honored.
        mockAnalyzeImage.mockImplementationOnce(async (_img: string, signal?: AbortSignal) => {
          if (signal?.aborted) {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            throw e;
          }
          return { mode: 'label', verdict: 'safe', flagged_ingredients: [], allergen_warnings: [], explanation: '', confidence: 'high' } as any;
        });

        const { getByLabelText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        await act(async () => {
          fireEvent.press(getByLabelText('Cancel scan'));
        });
        await act(async () => {
          resolveManipulate({ base64: 'mock-base64-image-data', uri: 'file://m.jpg' });
        });

        expect(sendFailureBeacon).toHaveBeenCalledTimes(1);
        expect((sendFailureBeacon as jest.Mock).mock.calls[0].slice(0, 2)).toEqual(['ocr', 'cancelled']);
        expect(mockPush).not.toHaveBeenCalled();
        // Either the request was never made, or it was made with an aborted signal.
        for (const call of mockAnalyzeImage.mock.calls) expect(call[1]?.aborted).toBe(true);
      });

      it('encodes the photo at 1024px / JPEG 0.6 — the Phase B measurement, not a guess', async () => {
        // 9 real labels through Vision (plan B1, 2026-08-28): 0.6 reads the
        // same text as 0.7 for ~15% fewer bytes; 0.5 lost 5.1% on the densest
        // label. Change the number only with a new table.
        startPickedScan();
        const { getByLabelText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        const ImageManipulator = require('expo-image-manipulator');
        expect(ImageManipulator.manipulateAsync).toHaveBeenCalledWith(
          'file://picked.jpg',
          [{ resize: { width: 1024 } }],
          expect.objectContaining({ compress: 0.6, base64: true })
        );
      });

      it('a scan that completes normally beacons nothing', async () => {
        mockLaunchLibrary.mockResolvedValueOnce({
          canceled: false,
          assets: [{ uri: 'file://picked.jpg' }],
        } as any);
        mockAnalyzeImage.mockResolvedValueOnce({
          mode: 'label',
          verdict: 'safe',
          flagged_ingredients: [],
          allergen_warnings: [],
          explanation: 'All clear.',
          confidence: 'high',
        } as any);
        const { getByLabelText } = render(<CameraScreen />);
        await act(async () => {
          fireEvent.press(getByLabelText('Choose a photo instead'));
        });
        expect(sendFailureBeacon).not.toHaveBeenCalled();
      });
    });

    it("shows the couldn't-read screen when a picked photo fails OCR", async () => {
      mockLaunchLibrary.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file://picked.jpg' }],
      } as any);
      mockAnalyzeImage.mockRejectedValueOnce(
        new APIError("Couldn't read the text.", 'ocr_failed')
      );

      const { getByLabelText, getByText } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Choose a photo instead'));
      });

      await waitFor(() => {
        expect(getByText("Couldn't read that")).toBeTruthy();
      });
    });

    it('shows the offline screen when a picked photo hits a network error', async () => {
      mockLaunchLibrary.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: 'file://picked.jpg' }],
      } as any);
      mockAnalyzeImage.mockRejectedValueOnce(
        new APIError('Network error. Please check your connection.', 'network')
      );

      const { getByLabelText, getByText } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Choose a photo instead'));
      });

      await waitFor(() => {
        expect(getByText("You're offline")).toBeTruthy();
      });
    });
  });

  it('"Choose a photo instead" opens the image picker', async () => {
    mockAnalyzeImage.mockRejectedValueOnce(
      new APIError("Couldn't read the text.", 'ocr_failed')
    );
    mockLaunchLibrary.mockResolvedValueOnce({ canceled: true } as any);

    const { getByLabelText, getByText } = render(<CameraScreen />);

    await act(async () => {
      fireEvent.press(getByLabelText('Capture photo of ingredients'));
    });

    await waitFor(() => {
      expect(getByText("Couldn't read that")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.press(getByLabelText('Choose a photo instead'));
    });

    expect(mockLaunchLibrary).toHaveBeenCalled();
  });
});

describe('barcode recovery (plans/barcode-recovery-2026-09-05.md)', () => {
  // A barcode that comes up empty — 404 not_found, or a 200 the server marked
  // result_reason: missing_context — used to be a toast or an amber verdict.
  // Both now go straight to a photo-only camera with a neutral notice over it.
  const BARCODE = '7311041088219';
  const SENTINEL_NAME = 'SENTINEL Ostrahagen Crispbread';
  const MISSING_CONTEXT = {
    mode: 'label',
    verdict: 'caution',
    flagged_ingredients: [],
    allergen_warnings: [],
    explanation: `Found "${SENTINEL_NAME}" but no ingredient data is available.`,
    confidence: 'low',
    product_name: SENTINEL_NAME,
    barcode: BARCODE,
    data_source: 'openfoodfacts',
    result_reason: 'missing_context',
  } satisfies AnalysisResult & { data_source: string };
  const UNMARKED_CAUTION = {
    mode: 'label',
    verdict: 'caution',
    flagged_ingredients: ['natural flavors'],
    allergen_warnings: [],
    explanation: 'Ambiguous ingredient.',
    confidence: 'low',
    product_name: SENTINEL_NAME,
    barcode: BARCODE,
  } satisfies AnalysisResult;
  const LABEL_RESULT = {
    mode: 'label',
    verdict: 'unsafe',
    flagged_ingredients: ['wheat flour'],
    allergen_warnings: [],
    explanation: 'Contains wheat.',
    confidence: 'high',
  } satisfies AnalysisResult;

  async function scan(getByTestId: any, code = BARCODE) {
    await act(async () => {
      await getByTestId('camera-view').props.onBarcodeScanned({ data: code, type: 'ean13' });
    });
  }

  function recoveryEvents(stage?: string) {
    return mockSendRecoveryEvent.mock.calls.filter((c: any[]) => !stage || c[2] === stage);
  }

  describe('entering recovery', () => {
    it('a 404 not_found opens the photo camera under a persistent "Product not found" notice — no toast, no result, no history', async () => {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByText, queryByText, getByLabelText } = render(<CameraScreen />);

      await scan(getByTestId);

      expect(getByText('Product not found')).toBeTruthy();
      // Straight to the photo camera: no screen or tap in between
      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(getByLabelText('Capture photo of the ingredient label')).toBeTruthy();
      expect(getByLabelText('Scan another product')).toBeTruthy();
      expect(mockPush).not.toHaveBeenCalled();
      expect(addRecentScan).not.toHaveBeenCalled();
      expect(incrementLifetimeScanCount).not.toHaveBeenCalled();
    });

    it('a marked missing_context 200 lands on "No ingredients on file" with the product identity, and is not saved or counted', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      const { getByTestId, getByText, queryByText } = render(<CameraScreen />);

      await scan(getByTestId);

      expect(getByText('No ingredients on file')).toBeTruthy();
      expect(getByText(SENTINEL_NAME)).toBeTruthy();
      // Missing information is not a verdict
      expect(queryByText('Caution')).toBeNull();
      expect(mockPush).not.toHaveBeenCalled();
      expect(addRecentScan).not.toHaveBeenCalled();
      expect(incrementLifetimeScanCount).not.toHaveBeenCalled();
    });

    it('a missing_context response without a product name still shows the notice, just without the name line', async () => {
      mockLookupBarcode.mockResolvedValueOnce({ ...MISSING_CONTEXT, product_name: null } as any);
      const { getByTestId, getByText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);
      expect(getByText('No ingredients on file')).toBeTruthy();
      expect(queryByText(SENTINEL_NAME)).toBeNull();
    });

    it('an unmarked low-confidence caution is a normal result — never reinterpreted as missing data', async () => {
      mockLookupBarcode.mockResolvedValueOnce(UNMARKED_CAUTION as any);
      const { getByTestId, queryByText } = render(<CameraScreen />);

      await scan(getByTestId);

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledWith(UNMARKED_CAUTION);
      expect(queryByText('No ingredients on file')).toBeNull();
      expect(queryByText('Product not found')).toBeNull();
      expect(mockSendRecoveryEvent).not.toHaveBeenCalled();
      // No recovery metadata rides along on a normal result
      expect(mockPush.mock.calls[0][0].params).not.toHaveProperty('recoveryFlowId');
    });

    it('beacons `shown` once per flow with a fresh flow ID — and nothing about the product', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      const { getByTestId, rerender } = render(<CameraScreen />);

      await scan(getByTestId);
      rerender(<CameraScreen />);

      expect(recoveryEvents('shown')).toHaveLength(1);
      expect(recoveryEvents('shown')[0]).toEqual(['flow-1', 'missing_context', 'shown']);
      expect(JSON.stringify(mockSendRecoveryEvent.mock.calls)).not.toContain('SENTINEL');
      expect(JSON.stringify(mockSendRecoveryEvent.mock.calls)).not.toContain(BARCODE);
    });

    it('says nothing to VoiceOver when the flow is left before the announcement', async () => {
      const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByLabelText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => { fireEvent.press(getByLabelText('Scan another product')); });
      await act(async () => { jest.advanceTimersByTime(1000); });
      expect(announce).not.toHaveBeenCalled();
      announce.mockRestore();
    });

    it('caps text growth for everything that shares the column with the shutter', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      const { getByTestId, getByText } = render(<CameraScreen />);
      await scan(getByTestId);
      for (const text of [
        'Scan another product',
        'No ingredients on file',
        SENTINEL_NAME,
        'We can’t tell if it’s gluten-free from the barcode.',
        'PHOTO ONLY',
        'Scan the ingredient label',
        'Include the ingredient list and allergen statement, then tap the capture button.',
      ]) {
        expect(getByText(text).props.maxFontSizeMultiplier).toBeLessThanOrEqual(1.4);
      }
    });

    it('tells VoiceOver once per flow why the camera is back', async () => {
      const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId } = render(<CameraScreen />);
      await scan(getByTestId);
      // Not in the tick that swaps the spinner for the camera: iOS can drop it
      expect(announce).not.toHaveBeenCalled();
      await act(async () => { jest.advanceTimersByTime(350); });
      expect(announce).toHaveBeenCalledTimes(1);
      await act(async () => { focusControl.blur(); });
      await act(async () => { focusControl.focus(); });
      await act(async () => { jest.advanceTimersByTime(1000); });
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce.mock.calls[0][0]).toContain('Product not found');
      announce.mockRestore();
    });

    it('a queued barcode callback arriving after recovery began does nothing', async () => {
      // expo-camera can deliver a callback that was already in flight when the
      // prop was unset. The handler must guard on its own, not just via the prop.
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByText } = render(<CameraScreen />);
      const staleHandler = getByTestId('camera-view').props.onBarcodeScanned;

      await scan(getByTestId);
      expect(getByText('Product not found')).toBeTruthy();

      await act(async () => {
        await staleHandler({ data: '0012345678905', type: 'upc_a' });
      });
      expect(mockLookupBarcode).toHaveBeenCalledTimes(1);
      expect(recoveryEvents('shown')).toHaveLength(1);
    });
  });

  describe('photo-only capture', () => {
    async function enterCapture(reject = true) {
      if (reject) mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      else mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      const utils = render(<CameraScreen />);
      await scan(utils.getByTestId);
      return utils;
    }

    it('a dead end opens the camera with barcode detection off and the approved copy', async () => {
      const { getByText, getByTestId, getByLabelText, queryByText } = await enterCapture();

      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(getByText('Scan the ingredient label')).toBeTruthy();
      expect(getByText('Include the ingredient list and allergen statement, then tap the capture button.')).toBeTruthy();
      expect(queryByText('Point at a label, menu, or barcode')).toBeNull();
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();
      // Shipped control positions preserved: torch, library, shutter, Recents
      expect(getByLabelText('Turn on flashlight')).toBeTruthy();
      expect(getByLabelText('Upload photo from library')).toBeTruthy();
      expect(getByLabelText('Capture photo of the ingredient label')).toBeTruthy();
      expect(getByLabelText('View recent scans')).toBeTruthy();
      expect(getByLabelText('Scan another product')).toBeTruthy();
      // Merely opening the camera is not a photo start
      expect(recoveryEvents('photo_started')).toHaveLength(0);
    });

    it('barcode detection stays off through the whole flow — the re-arm timer must not turn it back on', async () => {
      const { getByTestId } = await enterCapture();
      await act(async () => {
        jest.advanceTimersByTime(5000);
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();
    });

    it('the shutter beacons photo_started (camera), and the result carries the flow to the result screen', async () => {
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByLabelText } = await enterCapture();

      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));

      expect(recoveryEvents('photo_started')).toEqual([['flow-1', 'not_found', 'photo_started', { source: 'camera' }]]);
      expect(mockPush.mock.calls[0][0].params).toMatchObject({
        recoveryFlowId: 'flow-1',
        recoveryReason: 'not_found',
        result: JSON.stringify(LABEL_RESULT),
      });
      // The recovered result is counted and saved once, as the photo result only
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledWith(LABEL_RESULT);
      // The result screen owns result_displayed — the camera never sends it
      expect(recoveryEvents('result_displayed')).toHaveLength(0);
      expect(recoveryEvents('exited')).toHaveLength(0);
    });

    it('after a completed flow the camera is back to normal capture — Back never lands on the missing-data screen', async () => {
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByLabelText, getByText, queryByText, getByTestId } = await enterCapture(false);

      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));

      expect(queryByText('PHOTO ONLY')).toBeNull();
      expect(queryByText('No ingredients on file')).toBeNull();
      expect(getByText('Point at a label, menu, or barcode')).toBeTruthy();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeDefined();
    });

    it('a completed flow does not attach to the next product', async () => {
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByLabelText, getByTestId } = await enterCapture();
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));

      // Next product: a normal barcode result
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      mockLookupBarcode.mockResolvedValueOnce(UNMARKED_CAUTION as any);
      await scan(getByTestId, '0012345678905');
      expect(mockPush).toHaveBeenCalledTimes(2);
      expect(mockPush.mock.calls[1][0].params).not.toHaveProperty('recoveryFlowId');
      expect(recoveryEvents()).toHaveLength(2); // shown + photo_started only
    });

    it('a library pick beacons photo_started (picker); a picker cancel keeps the flow open and is not an exit', async () => {
      mockLaunchLibrary.mockResolvedValueOnce({ canceled: true } as any);
      const { getByLabelText, getByText } = await enterCapture();

      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(recoveryEvents('photo_started')).toHaveLength(0);
      expect(recoveryEvents('exited')).toHaveLength(0);

      mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'file://picked.jpg' }] } as any);
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
      expect(recoveryEvents('photo_started')).toEqual([['flow-1', 'not_found', 'photo_started', { source: 'picker' }]]);
    });

    it("couldn't-read keeps recovery intent: Try again returns to photo-only, and the retry beacons photo_started again on the same flow", async () => {
      mockAnalyzeImage.mockRejectedValueOnce(new APIError("Couldn't read", 'ocr_failed'));
      const { getByLabelText, getByText, getByTestId } = await enterCapture();

      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());
      expect(recoveryEvents('exited')).toHaveLength(0);

      await act(async () => {
        fireEvent.press(getByLabelText('Turn on flashlight & retry'));
      });
      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();

      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
      expect(recoveryEvents('photo_started')).toHaveLength(2);
      expect(recoveryEvents('photo_started').every((c: any[]) => c[0] === 'flow-1')).toBe(true);
    });

    it('a library photo that fails to read gets the photo-specific copy and never a flashlight fix', async () => {
      mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'file://picked.jpg' }] } as any);
      mockAnalyzeImage.mockRejectedValueOnce(new APIError("Couldn't read", 'ocr_failed'));
      const { getByLabelText, getByText, queryByLabelText } = await enterCapture();

      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      await waitFor(() => expect(getByText("Couldn't read that")).toBeTruthy());
      expect(getByText('The text in that photo was too small or blurry to read. Try a closer photo of the ingredient list.')).toBeTruthy();
      expect(queryByLabelText('Turn on flashlight & retry')).toBeNull();
      expect(getByLabelText('Choose another photo')).toBeTruthy();
    });

    it('offline during the photo keeps recovery: Try again returns to photo-only', async () => {
      mockAnalyzeImage.mockRejectedValueOnce(new APIError('Offline', 'network'));
      const { getByLabelText, getByText } = await enterCapture();
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(getByText("You're offline")).toBeTruthy());
      await act(async () => {
        fireEvent.press(getByLabelText('Try again'));
      });
      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(recoveryEvents('exited')).toHaveLength(0);
    });

    it('Cancel during analysis returns to photo-only capture, not normal scanning', async () => {
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}) as any);
      const { getByLabelText, getByText, queryByText } = await enterCapture();
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      expect(getByText('Uploading photo…')).toBeTruthy();

      await act(async () => {
        fireEvent.press(getByText('Cancel'));
      });
      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(getByText('Product not found')).toBeTruthy(); // still says why
      expect(sendFailureBeacon).toHaveBeenCalledWith('ocr', 'cancelled', expect.any(Number));
      expect(recoveryEvents('exited')).toHaveLength(0);
    });

    it('backgrounding mid-photo drops the request and resumes on a usable photo-only camera — no auto-retry', async () => {
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}) as any);
      const { getByLabelText, getByText } = await enterCapture();
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });

      const listener = (AppState.addEventListener as jest.Mock).mock.calls.at(-1)[1];
      await act(async () => {
        listener('background');
      });
      await act(async () => {
        listener('active');
      });
      expect(getByText('PHOTO ONLY')).toBeTruthy();
      expect(mockAnalyzeImage).toHaveBeenCalledTimes(1);
      expect(sendFailureBeacon).toHaveBeenCalledWith('ocr', 'interrupted');
    });

    it('with camera permission denied, the library route still works inside recovery', async () => {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByLabelText, getByText, rerender } = render(<CameraScreen />);
      await scan(getByTestId);
      permissionControl.granted = false;
      rerender(<CameraScreen />);
      expect(getByText('Camera access')).toBeTruthy();

      mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'file://picked.jpg' }] } as any);
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      await act(async () => {
        fireEvent.press(getByLabelText('Choose a photo instead'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
      expect(recoveryEvents('photo_started')).toEqual([['flow-1', 'not_found', 'photo_started', { source: 'picker' }]]);
      expect(mockPush.mock.calls[0][0].params).toMatchObject({ recoveryFlowId: 'flow-1' });
    });
  });

  describe('exiting recovery', () => {
    it('"Scan another product" beacons exited and returns to normal scanning', async () => {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByLabelText, getByText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);

      await act(async () => {
        fireEvent.press(getByLabelText('Scan another product'));
      });

      expect(queryByText('Product not found')).toBeNull();
      expect(getByText('Point at a label, menu, or barcode')).toBeTruthy();
      expect(recoveryEvents('exited')).toEqual([['flow-1', 'not_found', 'exited']]);
    });

    it('the exit pill in photo-only capture does the same', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      const { getByTestId, getByLabelText, getByText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);
      expect(getByText('PHOTO ONLY')).toBeTruthy();

      await act(async () => {
        fireEvent.press(getByLabelText('Scan another product'));
      });
      expect(queryByText('PHOTO ONLY')).toBeNull();
      expect(getByText('Point at a label, menu, or barcode')).toBeTruthy();
      expect(recoveryEvents('exited')).toEqual([['flow-1', 'missing_context', 'exited']]);
    });

    it('does not immediately reopen on the same barcode: 2 s re-arm, then the dismissed code is silently ignored for 60 s', async () => {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByLabelText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => {
        fireEvent.press(getByLabelText('Scan another product'));
      });

      // Scanner is disarmed for the re-arm window
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeDefined();

      // Same code, still in frame: silence — no lookup, no prompt, no toast
      await scan(getByTestId);
      expect(mockLookupBarcode).toHaveBeenCalledTimes(1);
      expect(queryByText('Product not found')).toBeNull();
      expect(recoveryEvents('shown')).toHaveLength(1);

      // A different code works right away
      mockLookupBarcode.mockResolvedValueOnce(UNMARKED_CAUTION as any);
      await scan(getByTestId, '0012345678905');
      expect(mockLookupBarcode).toHaveBeenCalledTimes(2);
      expect(mockPush).toHaveBeenCalledTimes(1);

      // After the TTL the same code is retryable — as a fresh flow
      await act(async () => {
        jest.advanceTimersByTime(60000);
      });
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      await scan(getByTestId);
      expect(mockLookupBarcode).toHaveBeenCalledTimes(3);
      expect(recoveryEvents('shown')).toEqual([
        ['flow-1', 'not_found', 'shown'],
        ['flow-2', 'not_found', 'shown'],
      ]);
    });

    it('a completed flow suppresses its barcode too — Back with the product still in frame does not reopen the question the photo just answered', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByTestId, getByLabelText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of the ingredient label'));
      });
      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });

      // Same code: no lookup (which would also be a server scan event), no prompt
      await scan(getByTestId);
      expect(mockLookupBarcode).toHaveBeenCalledTimes(1);
      expect(queryByText('No ingredients on file')).toBeNull();
      expect(recoveryEvents('shown')).toHaveLength(1);

      // A different product scans normally
      mockLookupBarcode.mockResolvedValueOnce(UNMARKED_CAUTION as any);
      await scan(getByTestId, '0012345678905');
      expect(mockLookupBarcode).toHaveBeenCalledTimes(2);
      expect(mockPush).toHaveBeenCalledTimes(2);
    });

    it('an exit within the lookup re-arm window still holds the scanner for the full 2 s', async () => {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByLabelText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => {
        jest.advanceTimersByTime(1500);
        fireEvent.press(getByLabelText('Scan another product'));
      });
      await act(async () => {
        jest.advanceTimersByTime(1000); // the lookup's own timer would have fired here
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeDefined();
    });

    it('opening Recents from photo-only capture exits the flow', async () => {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const { getByTestId, getByLabelText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => {
        fireEvent.press(getByLabelText('View recent scans'));
      });
      expect(mockPush).toHaveBeenCalledWith('/recents');
      expect(recoveryEvents('exited')).toEqual([['flow-1', 'not_found', 'exited']]);
      expect(queryByText('PHOTO ONLY')).toBeNull();
    });

    it('Recents outside a flow beacons nothing', async () => {
      const { getByLabelText } = render(<CameraScreen />);
      await act(async () => {
        fireEvent.press(getByLabelText('View recent scans'));
      });
      expect(mockPush).toHaveBeenCalledWith('/recents');
      expect(mockSendRecoveryEvent).not.toHaveBeenCalled();
    });
  });

  describe('second-grill regressions on the normal path', () => {
    beforeEach(() => {
      // The AppState listener reads `appState.current.match(...)`; the mock
      // ships no currentState, so seed it here rather than depend on an
      // earlier describe having done so.
      (AppState as any).currentState = 'active';
    });

    it('a Cancel that lands while the result is being saved does not drop it — no abort, no false beacon, the result still pushes', async () => {
      let resolveCount: (n: number) => void = () => {};
      (incrementLifetimeScanCount as jest.Mock).mockReturnValueOnce(new Promise((r) => { resolveCount = r; }));
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByLabelText, getByText } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Capture photo of ingredients'));
      });
      // analyzeImage has resolved; navigateToResult is waiting on the count write
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(mockPush).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.press(getByText('Cancel'));
      });
      await act(async () => {
        resolveCount(7);
      });

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params.scanCount).toBe('7');
      expect(addRecentScan).toHaveBeenCalledWith(LABEL_RESULT);
      expect(sendFailureBeacon).not.toHaveBeenCalled();
    });

    it('backgrounding during the history write of a barcode result does not strand a spent count', async () => {
      let resolveSave: () => void = () => {};
      (addRecentScan as jest.Mock).mockReturnValueOnce(new Promise<void>((r) => { resolveSave = r; }));
      mockLookupBarcode.mockResolvedValueOnce(UNMARKED_CAUTION as any);
      const { getByTestId } = render(<CameraScreen />);

      // Not awaited: the handler itself is waiting on the save we hold open
      await act(async () => {
        getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      expect(addRecentScan).toHaveBeenCalledTimes(1);

      const listener = (AppState.addEventListener as jest.Mock).mock.calls.at(-1)[1];
      await act(async () => {
        listener('background');
      });
      await act(async () => {
        resolveSave();
      });

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(sendFailureBeacon).not.toHaveBeenCalled();
    });

    it('an app switch while the photo library is open does not discard the photo the user then picks', async () => {
      let resolvePick: (r: any) => void = () => {};
      mockLaunchLibrary.mockReturnValueOnce(new Promise((r) => { resolvePick = r; }) as any);
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByLabelText } = render(<CameraScreen />);

      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      const listener = (AppState.addEventListener as jest.Mock).mock.calls.at(-1)[1];
      await act(async () => {
        listener('background');
      });
      await act(async () => {
        listener('active');
      });
      await act(async () => {
        resolvePick({ canceled: false, assets: [{ uri: 'file://picked.jpg' }] });
      });

      await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
      expect(mockAnalyzeImage).toHaveBeenCalledTimes(1);
      expect(sendFailureBeacon).not.toHaveBeenCalled();
    });

    it('a picker failure shows a fixed message, never the raw native error', async () => {
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation();
      mockLaunchLibrary.mockRejectedValueOnce(new Error('NSPhotoLibrary SENTINEL_NATIVE'));
      const { getByLabelText } = render(<CameraScreen />);
      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(alertSpy.mock.calls)).not.toContain('SENTINEL_NATIVE');
      // and the shutter/picker are usable again
      mockLaunchLibrary.mockResolvedValueOnce({ canceled: true } as any);
      await act(async () => {
        fireEvent.press(getByLabelText('Upload photo from library'));
      });
      expect(mockLaunchLibrary).toHaveBeenCalledTimes(2);
    });
  });

  describe('stale and unfocused callbacks', () => {
    it('does not beacon shown for a recovery prompt under an unfocused route', async () => {
      let resolveLookup!: (r: typeof MISSING_CONTEXT) => void;
      mockLookupBarcode.mockReturnValueOnce(new Promise((resolve) => { resolveLookup = resolve; }));
      const { getByTestId } = render(<CameraScreen />);
      await act(async () => {
        getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      await act(async () => { focusControl.blur(); });
      await act(async () => { resolveLookup(MISSING_CONTEXT); });
      expect(recoveryEvents('shown')).toHaveLength(0);
      await act(async () => { focusControl.focus(); });
      expect(recoveryEvents('shown')).toHaveLength(1);
    });

    it('rapid double shutter presses start only one recovery photo', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT);
      mockTakePictureAsync.mockReturnValueOnce(new Promise(() => {}));
      const { getByTestId, getByLabelText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => {
        const shutter = getByLabelText('Capture photo of the ingredient label');
        fireEvent.press(shutter);
        fireEvent.press(shutter);
      });
      expect(mockTakePictureAsync).toHaveBeenCalledTimes(1);
    });

    it('late photo errors and progress cannot disturb a replacement scan', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT);
      let rejectOld!: (e: Error) => void;
      mockAnalyzeImage.mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }));
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}));
      mockLaunchLibrary.mockResolvedValue({ canceled: false, assets: [{ uri: 'file://photo.jpg' }] } as any);
      const { getByTestId, getByLabelText, getByText, queryByText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => { fireEvent.press(getByLabelText('Upload photo from library')); });
      const oldProgress = mockAnalyzeImage.mock.calls[0][2]!;
      await act(async () => { fireEvent.press(getByLabelText('Cancel scan')); });
      await act(async () => { fireEvent.press(getByLabelText('Upload photo from library')); });
      await act(async () => {
        oldProgress({ phase: 'reading' });
        rejectOld(new APIError('Offline', 'network'));
      });
      expect(getByText('Uploading photo…')).toBeTruthy();
      expect(queryByText("You're offline")).toBeNull();
      await act(async () => { fireEvent.press(getByLabelText('Cancel scan')); });
      expect(mockAnalyzeImage.mock.calls[1][1]!.aborted).toBe(true);
      expect(getByText('PHOTO ONLY')).toBeTruthy();
    });

    it('does not pre-apply the torch when a dead end remounts the camera', async () => {
      // Held open so the spinner really replaces the camera, as in real use
      let resolveLookup!: (r: typeof MISSING_CONTEXT) => void;
      mockLookupBarcode.mockReturnValueOnce(new Promise((resolve) => { resolveLookup = resolve; }));
      const { getByTestId, queryByTestId, getByLabelText } = render(<CameraScreen />);
      await act(async () => {
        jest.advanceTimersByTime(1000);
        fireEvent.press(getByLabelText('Turn on flashlight'));
      });
      cameraReadyControl.auto = false;
      await act(async () => {
        getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      expect(queryByTestId('camera-view')).toBeNull();
      await act(async () => { resolveLookup(MISSING_CONTEXT); });
      expect(getByTestId('camera-view').props.enableTorch).toBe(false);
      await act(async () => { cameraReadyControl.fire(); });
      await act(async () => { jest.advanceTimersByTime(750); });
      expect(getByTestId('camera-view').props.enableTorch).toBe(true);
    });

    it.each(['200', '404'])('a cancelled barcode %s cannot clear a newer photo request', async (outcome) => {
      let resolveLookup!: (r: typeof MISSING_CONTEXT) => void;
      let rejectLookup!: (e: Error) => void;
      mockLookupBarcode.mockReturnValueOnce(new Promise((resolve, reject) => {
        resolveLookup = resolve;
        rejectLookup = reject;
      }));
      mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'file://new.jpg' }] } as any);
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}));
      const { getByTestId, getByLabelText, getByText } = render(<CameraScreen />);
      await act(async () => {
        getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      await act(async () => { fireEvent.press(getByLabelText('Cancel scan')); });
      await act(async () => { fireEvent.press(getByLabelText('Upload photo from library')); });
      const newerSignal = mockAnalyzeImage.mock.calls[0][1]!;
      await act(async () => {
        if (outcome === '200') resolveLookup(MISSING_CONTEXT);
        else rejectLookup(new APIError('Product not found', 'not_found'));
      });
      expect(getByText('Uploading photo…')).toBeTruthy();
      await act(async () => { fireEvent.press(getByLabelText('Cancel scan')); });
      expect(newerSignal.aborted).toBe(true);
      expect(sendFailureBeacon).toHaveBeenLastCalledWith('ocr', 'cancelled', expect.any(Number));
    });

    it('a cancelled recovery photo cannot complete the flow after its replacement started', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      let resolveOld!: (r: typeof LABEL_RESULT) => void;
      mockAnalyzeImage.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}));
      mockLaunchLibrary.mockResolvedValue({ canceled: false, assets: [{ uri: 'file://photo.jpg' }] } as any);
      const { getByTestId, getByLabelText, getByText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => { fireEvent.press(getByLabelText('Upload photo from library')); });
      await act(async () => { fireEvent.press(getByLabelText('Cancel scan')); });
      await act(async () => { fireEvent.press(getByLabelText('Upload photo from library')); });
      await act(async () => { resolveOld(LABEL_RESULT); });
      expect(mockPush).not.toHaveBeenCalled();
      expect(addRecentScan).not.toHaveBeenCalled();
      expect(getByText('Uploading photo…')).toBeTruthy();
      await act(async () => { fireEvent.press(getByLabelText('Cancel scan')); });
      expect(mockAnalyzeImage.mock.calls[1][1]!.aborted).toBe(true);
      expect(getByText('PHOTO ONLY')).toBeTruthy();
    });

    it('leaving recovery for Recents while the shutter is pending discards the late photo', async () => {
      mockLookupBarcode.mockResolvedValueOnce(MISSING_CONTEXT as any);
      let resolvePhoto!: (photo: { uri: string }) => void;
      mockTakePictureAsync.mockReturnValueOnce(new Promise((resolve) => { resolvePhoto = resolve; }));
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT as any);
      const { getByTestId, getByLabelText } = render(<CameraScreen />);
      await scan(getByTestId);
      await act(async () => { fireEvent.press(getByLabelText('Capture photo of the ingredient label')); });
      await act(async () => {
        fireEvent.press(getByLabelText('View recent scans'));
        focusControl.blur();
      });
      await act(async () => { resolvePhoto({ uri: 'file://late.jpg' }); });
      expect(mockAnalyzeImage).not.toHaveBeenCalled();
      expect(mockPush.mock.calls).toEqual([['/recents']]);
      expect(addRecentScan).not.toHaveBeenCalled();
    });

    it('a barcode response that lands after Cancel neither pushes a result nor opens recovery', async () => {
      let resolveLookup: (r: any) => void = () => {};
      mockLookupBarcode.mockReturnValueOnce(new Promise((r) => { resolveLookup = r; }) as any);
      const { getByTestId, getByText, queryByText } = render(<CameraScreen />);

      await act(async () => {
        getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      expect(getByText(`Looking up barcode ${BARCODE}…`)).toBeTruthy();
      await act(async () => {
        fireEvent.press(getByText('Cancel'));
      });
      expect(sendFailureBeacon).toHaveBeenCalledWith('barcode', 'cancelled', expect.any(Number));

      await act(async () => {
        resolveLookup(MISSING_CONTEXT);
      });
      expect(queryByText('No ingredients on file')).toBeNull();
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockSendRecoveryEvent).not.toHaveBeenCalled();
    });

    it('a 404 that lands after Cancel does not open the recovery prompt', async () => {
      let rejectLookup: (e: any) => void = () => {};
      mockLookupBarcode.mockReturnValueOnce(new Promise((_, r) => { rejectLookup = r; }) as any);
      const { getByTestId, getByText, queryByText } = render(<CameraScreen />);
      await act(async () => {
        getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      await act(async () => {
        fireEvent.press(getByText('Cancel'));
      });
      await act(async () => {
        rejectLookup(new APIError('Product not found', 'not_found'));
      });
      expect(queryByText('Product not found')).toBeNull();
      expect(mockSendRecoveryEvent).not.toHaveBeenCalled();
    });

    it('never starts a lookup while the screen is under Results or Recents', async () => {
      const { getByTestId } = render(<CameraScreen />);
      const handler = getByTestId('camera-view').props.onBarcodeScanned;
      expect(handler).toBeDefined();

      await act(async () => {
        focusControl.blur();
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();
      await act(async () => {
        await handler({ data: BARCODE, type: 'ean13' }); // queued callback
      });
      expect(mockLookupBarcode).not.toHaveBeenCalled();

      await act(async () => {
        focusControl.focus();
      });
      expect(getByTestId('camera-view').props.onBarcodeScanned).toBeDefined();
    });
  });
});

describe('retake state (plans/retake-state-2026-10-11.md)', () => {
  // Decision 009: a photo the server couldn't read fully comes back with a
  // known retake_reason. The app shows a retake screen instead of a verdict:
  // nothing counted, saved or pushed until the user asks to see the result,
  // and the next photo carries the reason back as retake_after, once.
  const RETAKE = (reason: string, extra: Partial<AnalysisResult> = {}) => ({
    mode: 'label', verdict: 'caution', caution_reason: 'incomplete', retake_reason: reason,
    flagged_ingredients: [], allergen_warnings: [],
    explanation: `SENTINEL explanation for ${reason}`, confidence: 'low', ...extra,
  }) as AnalysisResult;
  const HELD_BACK = { ...RETAKE('no_heading'), retake_reason: undefined, flagged_ingredients: ['oats'] } as AnalysisResult;
  const LABEL_RESULT = {
    mode: 'label',
    verdict: 'unsafe',
    flagged_ingredients: ['wheat flour'],
    allergen_warnings: [],
    explanation: 'Contains wheat.',
    confidence: 'high',
  } satisfies AnalysisResult;
  const BARCODE = '7311041088219';

  beforeEach(() => {
    (AppState as any).currentState = 'active';
  });

  async function capture(utils: any) {
    await act(async () => { fireEvent.press(utils.getByLabelText('Capture photo of ingredients')); });
  }
  async function pick(utils: any, uri = 'file://picked.jpg') {
    mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri }] } as any);
    await act(async () => { fireEvent.press(utils.getByLabelText('Upload photo from library')); });
  }
  async function scan(utils: any, code = BARCODE) {
    await act(async () => {
      await utils.getByTestId('camera-view').props.onBarcodeScanned({ data: code, type: 'ean13' });
    });
  }
  // Puts the retake screen up from a camera capture or a library pick.
  async function showRetake(utils: any, reason = 'no_heading', via: 'camera' | 'picker' = 'camera') {
    mockAnalyzeImage.mockResolvedValueOnce(RETAKE(reason));
    if (via === 'camera') await capture(utils);
    else await pick(utils);
    expect(utils.getByText('Retake the photo')).toBeTruthy();
  }

  it.each(['no_heading', 'no_end', 'too_little_text', 'unclear'])(
    'a %s retake_reason shows the retake screen — nothing counted, saved or pushed',
    async (reason) => {
      mockAnalyzeImage.mockResolvedValueOnce(RETAKE(reason));
      const utils = render(<CameraScreen />);
      await capture(utils);

      expect(utils.getByText('Retake the photo')).toBeTruthy();
      expect(utils.getByText(`SENTINEL explanation for ${reason}`)).toBeTruthy();
      expect(utils.getByLabelText('Retake')).toBeTruthy();
      expect(utils.getByLabelText('See what I could read')).toBeTruthy();
      // Not a verdict (D3)
      expect(utils.queryByText('Caution')).toBeNull();
      expect(mockPush).not.toHaveBeenCalled();
      expect(incrementLifetimeScanCount).not.toHaveBeenCalled();
      expect(addRecentScan).not.toHaveBeenCalled();
      // The camera is unmounted under the screen (R1)
      expect(utils.queryByTestId('camera-view')).toBeNull();
    },
  );

  it('an unknown retake_reason gets the normal result — the app branches only on a known value', async () => {
    mockAnalyzeImage.mockResolvedValueOnce(RETAKE('later_reason'));
    const utils = render(<CameraScreen />);
    await capture(utils);

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(utils.queryByText('Retake the photo')).toBeNull();
    expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
  });

  it('an incomplete caution the server held back for its warnings gets the amber card with its rows (R1)', async () => {
    mockAnalyzeImage.mockResolvedValueOnce(HELD_BACK);
    const utils = render(<CameraScreen />);
    await capture(utils);

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockPush.mock.calls[0][0].params.result).flagged_ingredients).toEqual(['oats']);
    expect(utils.queryByText('Retake the photo')).toBeNull();
  });

  it('a retake response that lands after the screen lost focus is dropped — nothing surfaces on return (R1)', async () => {
    let resolveScan!: (r: AnalysisResult) => void;
    mockAnalyzeImage.mockReturnValueOnce(new Promise((r) => { resolveScan = r; }));
    const utils = render(<CameraScreen />);
    await capture(utils);

    await act(async () => { focusControl.blur(); });
    await act(async () => { resolveScan(RETAKE('no_end')); });
    await act(async () => { focusControl.focus(); });

    expect(utils.queryByText('Retake the photo')).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
    expect(incrementLifetimeScanCount).not.toHaveBeenCalled();
    expect(utils.getByTestId('camera-view')).toBeTruthy();
    // Nothing was stashed either: the next photo is not a retake
    mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
    await capture(utils);
    expect(mockAnalyzeImage.mock.calls[1][3]).toBeUndefined();
  });

  it('"Retake" after a camera photo returns to the camera — no spinner, no beacon', async () => {
    const utils = render(<CameraScreen />);
    await showRetake(utils, 'no_heading', 'camera');
    expect(utils.queryByLabelText('Choose another photo')).toBeNull();

    await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });

    expect(utils.getByTestId('camera-view')).toBeTruthy();
    expect(utils.queryByText('Retake the photo')).toBeNull();
    expect(utils.queryByText('Uploading photo…')).toBeNull();
    expect(utils.queryByText('Reading ingredients…')).toBeNull();
    expect(sendFailureBeacon).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('"Choose another photo" after a library pick opens the picker; cancelling it keeps the screen and its way out (R5)', async () => {
    const utils = render(<CameraScreen />);
    await showRetake(utils, 'unclear', 'picker');
    expect(utils.queryByLabelText('Retake')).toBeNull();

    mockLaunchLibrary.mockResolvedValueOnce({ canceled: true } as any);
    await act(async () => { fireEvent.press(utils.getByLabelText('Choose another photo')); });

    expect(mockLaunchLibrary).toHaveBeenCalledTimes(2);
    expect(utils.getByText('Retake the photo')).toBeTruthy();
    expect(utils.getByLabelText('See what I could read')).toBeTruthy();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('the retake flag rides on the next photo only', async () => {
    const utils = render(<CameraScreen />);
    await showRetake(utils, 'no_heading', 'camera');
    await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });

    mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
    await capture(utils);
    expect(mockAnalyzeImage.mock.calls[1][3]).toBe('no_heading');
    expect(mockPush).toHaveBeenCalledTimes(1);

    mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
    await capture(utils);
    expect(mockAnalyzeImage.mock.calls[2][3]).toBeUndefined();
  });

  it('picking a photo from the retake screen sends the flag and clears the state (R5)', async () => {
    const utils = render(<CameraScreen />);
    await showRetake(utils, 'unclear', 'picker');

    let resolveScan!: (r: AnalysisResult) => void;
    mockAnalyzeImage.mockReturnValueOnce(new Promise((r) => { resolveScan = r; }));
    mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'file://second.jpg' }] } as any);
    await act(async () => { fireEvent.press(utils.getByLabelText('Choose another photo')); });

    expect(mockAnalyzeImage).toHaveBeenCalledTimes(2);
    expect(mockAnalyzeImage.mock.calls[1][3]).toBe('unclear');
    expect(utils.queryByText('Retake the photo')).toBeNull();
    expect(utils.getByText('Uploading photo…')).toBeTruthy();

    await act(async () => { resolveScan(LABEL_RESULT); });
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(utils.queryByText('Retake the photo')).toBeNull();
  });

  it('the retake flag expires after 5 minutes', async () => {
    const utils = render(<CameraScreen />);
    await showRetake(utils, 'no_heading', 'camera');
    await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });

    await act(async () => { jest.advanceTimersByTime(5 * 60 * 1000 + 1); });
    mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
    await capture(utils);
    expect(mockAnalyzeImage.mock.calls[1][3]).toBeUndefined();
  });

  it('a barcode lookup clears the retake flag', async () => {
    const utils = render(<CameraScreen />);
    await showRetake(utils, 'no_heading', 'camera');
    await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });

    mockLookupBarcode.mockResolvedValueOnce(LABEL_RESULT);
    await scan(utils);
    expect(mockLookupBarcode).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledTimes(1);

    mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
    await capture(utils);
    expect(mockAnalyzeImage).toHaveBeenCalledTimes(2);
    expect(mockAnalyzeImage.mock.calls[1][3]).toBeUndefined();
  });

  it('the camera unmounts under the retake screen and remounts through the ready gate — the torch comes back by the settle effect (R1)', async () => {
    const utils = render(<CameraScreen />);
    // Torch on, on a settled camera, before the scan
    await act(async () => {
      jest.advanceTimersByTime(1000);
      fireEvent.press(utils.getByLabelText('Turn on flashlight'));
    });
    expect(utils.getByTestId('camera-view').props.enableTorch).toBe(true);

    await showRetake(utils, 'no_end', 'camera');
    expect(utils.queryByTestId('camera-view')).toBeNull();

    cameraReadyControl.auto = false;
    await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });

    // Remounted, not yet ready: torch prop off, shutter shown disabled
    expect(utils.getByTestId('camera-view').props.enableTorch).toBe(false);
    expect(utils.getByLabelText('Turn off flashlight')).toBeTruthy(); // the user's choice is kept
    const shutter = utils.getByLabelText('Capture photo of ingredients');
    expect(StyleSheet.flatten(shutter.props.style).opacity).toBe(0.4);

    await act(async () => { cameraReadyControl.fire(); });
    expect(utils.getByTestId('camera-view').props.enableTorch).toBe(false);
    await act(async () => { jest.advanceTimersByTime(750); });
    expect(utils.getByTestId('camera-view').props.enableTorch).toBe(true);
  });

  it('a queued barcode callback under the retake screen starts no lookup (R4)', async () => {
    const utils = render(<CameraScreen />);
    const stale = utils.getByTestId('camera-view').props.onBarcodeScanned;
    await showRetake(utils, 'no_heading', 'camera');

    await act(async () => {
      await stale({ data: BARCODE, type: 'ean13' });
    });
    expect(mockLookupBarcode).not.toHaveBeenCalled();
    expect(utils.getByText('Retake the photo')).toBeTruthy();
  });

  it('with camera permission denied, a picked photo still gets the retake screen, offering another photo', async () => {
    permissionControl.granted = false;
    const utils = render(<CameraScreen />);
    mockAnalyzeImage.mockResolvedValueOnce(RETAKE('too_little_text'));
    mockLaunchLibrary.mockResolvedValueOnce({ canceled: false, assets: [{ uri: 'file://picked.jpg' }] } as any);
    await act(async () => { fireEvent.press(utils.getByLabelText('Choose a photo instead')); });

    expect(utils.getByText('Retake the photo')).toBeTruthy();
    expect(utils.getByLabelText('Choose another photo')).toBeTruthy();
    expect(utils.queryByText('Camera access')).toBeNull();
  });

  describe('"See what I could read"', () => {
    // The press handler a touchable rendered with, from that render — RNTL
    // queries return the host View, whose composite parent owns onPress.
    function onPressOf(el: any): () => void {
      let node = el;
      while (node && typeof node.props?.onPress !== 'function') node = node.parent;
      if (!node) throw new Error('no onPress found');
      return node.props.onPress;
    }
    function holdCount() {
      let resolveCount!: (n: number) => void;
      (incrementLifetimeScanCount as jest.Mock).mockReturnValueOnce(new Promise((r) => { resolveCount = r; }));
      return (n: number) => resolveCount(n);
    }
    async function seeResult(utils: any) {
      await act(async () => { fireEvent.press(utils.getByLabelText('See what I could read')); });
    }
    function recoveryEvents(stage?: string) {
      return mockSendRecoveryEvent.mock.calls.filter((c: any[]) => !stage || c[2] === stage);
    }
    async function enterCapture() {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const utils = render(<CameraScreen />);
      await scan(utils);
      expect(utils.getByText('PHOTO ONLY')).toBeTruthy();
      return utils;
    }

    it('commits once: count, history and push, then the camera is back under the result', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils, 'no_heading');

      await seeResult(utils);

      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledWith(RETAKE('no_heading'));
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params.result).toBe(JSON.stringify(RETAKE('no_heading')));
      expect(mockPush.mock.calls[0][0].params.scanCount).toBe('1');
      expect(utils.queryByText('Retake the photo')).toBeNull();
      expect(utils.getByTestId('camera-view')).toBeTruthy();
    });

    it('a double tap commits once (R1)', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils);

      await act(async () => {
        const link = utils.getByLabelText('See what I could read');
        fireEvent.press(link);
        fireEvent.press(link);
      });

      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledTimes(1);
    });

    it('after the push, and after Back from the result, there is no link left to tap (R2)', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils);
      const staleSee = onPressOf(utils.getByLabelText('See what I could read'));
      await seeResult(utils);
      expect(utils.queryByLabelText('See what I could read')).toBeNull();

      // A second tap queued from the old render finds the state gone
      await act(async () => { staleSee(); });
      await act(async () => { focusControl.blur(); });
      await act(async () => { focusControl.focus(); });

      expect(utils.queryByLabelText('See what I could read')).toBeNull();
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledTimes(1);
    });

    it('nothing re-enters while the count write is pending — including closures captured before the commit began (R3, R4)', async () => {
      const utils = render(<CameraScreen />);
      // Handlers from the camera render, before any scan
      const staleBarcode = utils.getByTestId('camera-view').props.onBarcodeScanned;
      const staleCapture = onPressOf(utils.getByLabelText('Capture photo of ingredients'));
      const staleLibrary = onPressOf(utils.getByLabelText('Upload photo from library'));
      const staleRecents = onPressOf(utils.getByLabelText('View recent scans'));
      await showRetake(utils, 'no_end');
      // Handlers from the retake screen's render, before the commit began
      const staleRetake = onPressOf(utils.getByLabelText('Retake'));
      const staleSee = onPressOf(utils.getByLabelText('See what I could read'));

      const resolveCount = holdCount();
      await seeResult(utils);
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.press(utils.getByLabelText('Retake'));
        fireEvent.press(utils.getByLabelText('See what I could read'));
        staleRetake();
        staleSee();
        await staleBarcode({ data: BARCODE, type: 'ean13' });
        await staleCapture();
        await staleLibrary();
        staleRecents();
      });

      expect(mockLookupBarcode).not.toHaveBeenCalled();
      expect(mockTakePictureAsync).toHaveBeenCalledTimes(1); // the original photo only
      expect(mockAnalyzeImage).toHaveBeenCalledTimes(1);
      expect(mockLaunchLibrary).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalledWith('/recents');
      expect(mockPush).not.toHaveBeenCalled();
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(utils.getByText('Retake the photo')).toBeTruthy();

      await act(async () => { resolveCount(4); });
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params.scanCount).toBe('4');
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(utils.queryByText('Retake the photo')).toBeNull();
    });

    // Case 5 of the plan (handleBarcodeScanned under a retake screen that is
    // not committing) is 'a queued barcode callback under the retake screen
    // starts no lookup (R4)' above.

    it('a throwing push is reported and leaves the screen interactive; the retry pushes without a second write (R5)', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils);
      mockPush.mockImplementationOnce(() => { throw new Error('nav'); });

      await seeResult(utils);

      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'nav' }), { context: 'result_push' });
      expect(utils.getByText('Retake the photo')).toBeTruthy();
      expect(utils.getByLabelText('See what I could read')).toBeTruthy();
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);

      await seeResult(utils);

      expect(mockPush).toHaveBeenCalledTimes(2);
      expect(mockPush.mock.calls[1][0].params.scanCount).toBe(mockPush.mock.calls[0][0].params.scanCount);
      expect(mockPush.mock.calls[1][0].params.result).toBe(JSON.stringify(RETAKE('no_heading')));
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(utils.queryByText('Retake the photo')).toBeNull();
    });

    it('a throwing push inside a recovery flow keeps the flow open until a push succeeds (R5)', async () => {
      const utils = await enterCapture();
      mockAnalyzeImage.mockResolvedValueOnce(RETAKE('no_heading'));
      await act(async () => { fireEvent.press(utils.getByLabelText('Capture photo of the ingredient label')); });
      expect(utils.getByText('Retake the photo')).toBeTruthy();
      mockPush.mockImplementationOnce(() => { throw new Error('nav'); });

      await seeResult(utils);
      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'nav' }), { context: 'result_push' });
      expect(utils.getByText('Retake the photo')).toBeTruthy();
      expect(recoveryEvents('exited')).toHaveLength(0);

      await seeResult(utils);
      expect(mockPush).toHaveBeenCalledTimes(2);
      expect(mockPush.mock.calls[1][0].params).toMatchObject({ recoveryFlowId: 'flow-1', recoveryReason: 'not_found' });
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(recoveryEvents('exited')).toHaveLength(0);
      // Handed off: back on normal capture, not photo-only
      expect(utils.queryByText('PHOTO ONLY')).toBeNull();
      expect(utils.getByText('Point at a label, menu, or barcode')).toBeTruthy();
    });

    it('cancelling "Choose another photo" inside a recovery flow keeps the way out, which completes the flow (R5)', async () => {
      const utils = await enterCapture();
      mockAnalyzeImage.mockResolvedValueOnce(RETAKE('unclear'));
      await pick(utils);
      expect(utils.getByText('Retake the photo')).toBeTruthy();

      mockLaunchLibrary.mockResolvedValueOnce({ canceled: true } as any);
      await act(async () => { fireEvent.press(utils.getByLabelText('Choose another photo')); });
      expect(utils.getByText('Retake the photo')).toBeTruthy();
      expect(utils.getByLabelText('See what I could read')).toBeTruthy();
      expect(recoveryEvents('exited')).toHaveLength(0);

      await seeResult(utils);
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params).toMatchObject({ recoveryFlowId: 'flow-1', recoveryReason: 'not_found' });
    });

    it('a picker result released while the commit is pending is discarded (R6)', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils, 'unclear', 'picker');
      let resolvePick!: (r: any) => void;
      mockLaunchLibrary.mockReturnValueOnce(new Promise((r) => { resolvePick = r; }) as any);
      await act(async () => { fireEvent.press(utils.getByLabelText('Choose another photo')); });
      expect(mockLaunchLibrary).toHaveBeenCalledTimes(2);

      const resolveCount = holdCount();
      await seeResult(utils);
      await act(async () => { resolvePick({ canceled: false, assets: [{ uri: 'file://late.jpg' }] }); });

      expect(mockAnalyzeImage).toHaveBeenCalledTimes(1);
      expect(utils.getByText('Retake the photo')).toBeTruthy();
      expect(mockPush).not.toHaveBeenCalled();

      await act(async () => { resolveCount(2); });
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockAnalyzeImage).toHaveBeenCalledTimes(1);
      expect(utils.queryByText('Retake the photo')).toBeNull();
    });

    it('the push-only retry carries the first write\'s scanCount (R6)', async () => {
      (incrementLifetimeScanCount as jest.Mock).mockResolvedValueOnce(7);
      const utils = render(<CameraScreen />);
      await showRetake(utils);
      mockPush.mockImplementationOnce(() => { throw new Error('nav'); });

      await seeResult(utils);
      await seeResult(utils);

      expect(mockPush.mock.calls.map((c) => c[0].params.scanCount)).toEqual(['7', '7']);
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
    });

    it('after a failed count write, the push-only retry carries 0 and storage is not read again (R6)', async () => {
      (incrementLifetimeScanCount as jest.Mock).mockRejectedValueOnce(new Error('disk'));
      const utils = render(<CameraScreen />);
      await showRetake(utils);
      mockPush.mockImplementationOnce(() => { throw new Error('nav'); });

      await seeResult(utils);
      await seeResult(utils);

      expect(mockPush.mock.calls.map((c) => c[0].params.scanCount)).toEqual(['0', '0']);
      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk' }), { context: 'scan_count_write' });
      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'nav' }), { context: 'result_push' });
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(addRecentScan).toHaveBeenCalledTimes(1);
    });

    it('a blur after the commit began still completes the push', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils);
      const resolveCount = holdCount();
      await seeResult(utils);

      await act(async () => { focusControl.blur(); });
      await act(async () => { resolveCount(3); });

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params.scanCount).toBe('3');
      expect(addRecentScan).toHaveBeenCalledTimes(1);
    });

    it('a tap while the screen is unfocused does nothing', async () => {
      const utils = render(<CameraScreen />);
      await showRetake(utils);
      const staleSee = onPressOf(utils.getByLabelText('See what I could read'));

      await act(async () => { focusControl.blur(); });
      await act(async () => { staleSee(); });

      expect(incrementLifetimeScanCount).not.toHaveBeenCalled();
      expect(addRecentScan).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
      expect(utils.getByText('Retake the photo')).toBeTruthy();
    });

    it('a rejected count write is reported and still pushes the result, with scan count 0 (R2)', async () => {
      (incrementLifetimeScanCount as jest.Mock).mockRejectedValueOnce(new Error('disk'));
      const utils = render(<CameraScreen />);
      await showRetake(utils);

      await seeResult(utils);

      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk' }), { context: 'scan_count_write' });
      expect(addRecentScan).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params.scanCount).toBe('0');
      expect(utils.queryByText('Retake the photo')).toBeNull();
    });

    it('on the normal path, a throwing push is reported and leaves the user on the camera — no alert, count spent once', async () => {
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation();
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
      mockPush.mockImplementationOnce(() => { throw new Error('nav'); });
      const utils = render(<CameraScreen />);

      await capture(utils);

      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'nav' }), { context: 'result_push' });
      expect(alertSpy).not.toHaveBeenCalled();
      expect(incrementLifetimeScanCount).toHaveBeenCalledTimes(1);
      expect(utils.getByTestId('camera-view')).toBeTruthy();
    });

    it('a rejected count write on the normal path is reported and still pushes with scan count 0 (R2)', async () => {
      (incrementLifetimeScanCount as jest.Mock).mockRejectedValueOnce(new Error('disk'));
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
      const utils = render(<CameraScreen />);

      await capture(utils);

      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk' }), { context: 'scan_count_write' });
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params.scanCount).toBe('0');
    });
  });

  describe('beacons and the recovery flow', () => {
    function recoveryEvents(stage?: string) {
      return mockSendRecoveryEvent.mock.calls.filter((c: any[]) => !stage || c[2] === stage);
    }
    function appStateListener() {
      return (AppState.addEventListener as jest.Mock).mock.calls.at(-1)[1];
    }
    async function enterCapture() {
      mockLookupBarcode.mockRejectedValueOnce(new APIError('Product not found', 'not_found'));
      const utils = render(<CameraScreen />);
      await scan(utils);
      expect(utils.getByText('PHOTO ONLY')).toBeTruthy();
      return utils;
    }
    // Retake screen → "Retake" → back on the camera with the flag pending.
    async function retakeThenBack(utils: any, reason = 'no_heading') {
      await showRetake(utils, reason);
      await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });
    }

    it('a cancelled retake scan carries retake_after on its beacon (R1)', async () => {
      const utils = render(<CameraScreen />);
      await retakeThenBack(utils);
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}));
      await capture(utils);

      await act(async () => { fireEvent.press(utils.getByText('Cancel')); });
      expect(sendFailureBeacon).toHaveBeenCalledWith('ocr', 'cancelled', expect.any(Number), 'no_heading');
    });

    it('a retake scan dropped by backgrounding carries retake_after on its beacon (R1)', async () => {
      const utils = render(<CameraScreen />);
      await retakeThenBack(utils);
      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}));
      await capture(utils);

      await act(async () => { appStateListener()('background'); });
      expect(sendFailureBeacon).toHaveBeenCalledWith('ocr', 'interrupted', undefined, 'no_heading');
    });

    it.each([
      ['timeout', new APIError('Weak connection', 'timeout')],
      ['network', new APIError('Connection problem', 'network')],
    ])('a retake scan that hits a %s hands retake_after to analyzeImage, which beacons it', async (_kind, error) => {
      jest.spyOn(Alert, 'alert').mockImplementation();
      const utils = render(<CameraScreen />);
      await retakeThenBack(utils, 'too_little_text');
      mockAnalyzeImage.mockRejectedValueOnce(error);
      await capture(utils);
      // The timeout/network beacons are sent inside analyzeImage (proved in
      // services/__tests__/api.test.ts); the screen's job is to pass the flag.
      expect(mockAnalyzeImage.mock.calls[1][3]).toBe('too_little_text');
    });

    it('an ordinary photo after a retake carries no retake_after on its cancel beacon (R2)', async () => {
      const utils = render(<CameraScreen />);
      await retakeThenBack(utils);
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT); // spends the flag
      await capture(utils);
      expect(mockPush).toHaveBeenCalledTimes(1);
      await act(async () => { focusControl.blur(); });
      await act(async () => { focusControl.focus(); });

      mockAnalyzeImage.mockReturnValueOnce(new Promise(() => {}));
      await capture(utils);
      await act(async () => { fireEvent.press(utils.getByText('Cancel')); });

      expect(mockAnalyzeImage.mock.calls[2][3]).toBeUndefined();
      expect(sendFailureBeacon).toHaveBeenLastCalledWith('ocr', 'cancelled', expect.any(Number));
    });

    it('a barcode lookup after a retake screen carries no retake_after on its cancel beacon (R2)', async () => {
      const utils = render(<CameraScreen />);
      await retakeThenBack(utils);
      mockLookupBarcode.mockReturnValueOnce(new Promise(() => {}));
      await act(async () => {
        utils.getByTestId('camera-view').props.onBarcodeScanned({ data: BARCODE, type: 'ean13' });
      });
      await act(async () => { fireEvent.press(utils.getByText('Cancel')); });

      expect(sendFailureBeacon).toHaveBeenLastCalledWith('barcode', 'cancelled', expect.any(Number));
    });

    it('a retake stopped offline by the pre-flight check sends no beacon and spends the flag (R2)', async () => {
      const utils = render(<CameraScreen />);
      await retakeThenBack(utils);
      mockAnalyzeImage.mockRejectedValueOnce(new APIError('You appear to be offline.', 'network'));
      await capture(utils);

      expect(utils.getByText("You're offline")).toBeTruthy();
      expect(mockAnalyzeImage.mock.calls[1][3]).toBe('no_heading');
      expect(sendFailureBeacon).not.toHaveBeenCalled();

      await act(async () => { fireEvent.press(utils.getByLabelText('Try again')); });
      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
      await capture(utils);
      expect(mockAnalyzeImage.mock.calls[2][3]).toBeUndefined();
    });

    it('a recovery flow survives a retake: no exit, no result, and "Retake" returns to photo-only capture', async () => {
      const utils = await enterCapture();
      mockAnalyzeImage.mockResolvedValueOnce(RETAKE('no_end'));
      await act(async () => { fireEvent.press(utils.getByLabelText('Capture photo of the ingredient label')); });

      expect(utils.getByText('Retake the photo')).toBeTruthy();
      expect(recoveryEvents('exited')).toHaveLength(0);
      // No push, so the result screen can't have sent result_displayed
      expect(mockPush).not.toHaveBeenCalled();
      expect(recoveryEvents('result_displayed')).toHaveLength(0);

      await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });
      expect(utils.getByText('PHOTO ONLY')).toBeTruthy();
      expect(utils.getByTestId('camera-view').props.onBarcodeScanned).toBeUndefined();

      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
      await act(async () => { fireEvent.press(utils.getByLabelText('Capture photo of the ingredient label')); });
      expect(recoveryEvents('photo_started')).toHaveLength(2);
      expect(mockAnalyzeImage.mock.calls[1][3]).toBe('no_end');
      expect(mockPush.mock.calls[0][0].params).toMatchObject({ recoveryFlowId: 'flow-1' });
    });

    it('"See what I could read" in a flow hands the flow to the result screen and then clears it', async () => {
      const utils = await enterCapture();
      mockAnalyzeImage.mockResolvedValueOnce(RETAKE('no_heading'));
      await act(async () => { fireEvent.press(utils.getByLabelText('Capture photo of the ingredient label')); });

      await act(async () => { fireEvent.press(utils.getByLabelText('See what I could read')); });
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush.mock.calls[0][0].params).toMatchObject({ recoveryFlowId: 'flow-1', recoveryReason: 'not_found' });
      expect(recoveryEvents('exited')).toHaveLength(0);

      // The flow is over: barcode scanning is back after the re-arm
      await act(async () => { jest.advanceTimersByTime(2000); });
      mockLookupBarcode.mockResolvedValueOnce(LABEL_RESULT);
      await scan(utils, '0012345678905');
      expect(mockLookupBarcode).toHaveBeenCalledTimes(2);
    });

    it('opening Recents from photo-only capture after a retake exits the flow and ends the retake (T4)', async () => {
      const utils = await enterCapture();
      mockAnalyzeImage.mockResolvedValueOnce(RETAKE('no_heading'));
      await act(async () => { fireEvent.press(utils.getByLabelText('Capture photo of the ingredient label')); });
      await act(async () => { fireEvent.press(utils.getByLabelText('Retake')); });

      await act(async () => { fireEvent.press(utils.getByLabelText('View recent scans')); });
      expect(mockPush).toHaveBeenCalledWith('/recents');
      expect(recoveryEvents('exited')).toEqual([['flow-1', 'not_found', 'exited']]);

      mockAnalyzeImage.mockResolvedValueOnce(LABEL_RESULT);
      await capture(utils);
      expect(mockAnalyzeImage.mock.calls[1][3]).toBeUndefined();
    });
  });
});
