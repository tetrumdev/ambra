// Hears what this app plays and what every other app plays, side by side on one clock, so the
// app can tell when another app (a per-app volume or EQ tool) reroutes its audio and how late.
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <Foundation/Foundation.h>
#include <stdatomic.h>
#include <unistd.h>

#define REROUTE_UNAVAILABLE (-20001)

typedef struct {
    float *own;
    float *others;
    size_t capacity;
    atomic_size_t frames;
} Capture;

static AudioObjectPropertyAddress global(AudioObjectPropertySelector selector) {
    return (AudioObjectPropertyAddress){selector, kAudioObjectPropertyScopeGlobal,
                                      kAudioObjectPropertyElementMain};
}

static AudioObjectID own_process(void) {
    AudioObjectPropertyAddress address = global(kAudioHardwarePropertyTranslatePIDToProcessObject);
    pid_t pid = getpid();
    AudioObjectID process = kAudioObjectUnknown;
    UInt32 size = sizeof(process);
    OSStatus status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, sizeof(pid),
                                                &pid, &size, &process);
    return status == noErr ? process : kAudioObjectUnknown;
}

// Whether any other process is playing: without one, nothing can be playing this app's audio.
int ambra_reroute_others_playing(void) {
    if (@available(macOS 14.2, *)) {
        AudioObjectPropertyAddress address = global(kAudioHardwarePropertyProcessObjectList);
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &address, 0, NULL, &size) != noErr)
            return 0;
        UInt32 count = size / sizeof(AudioObjectID);
        if (count == 0) return 0;
        AudioObjectID *processes = calloc(count, sizeof(AudioObjectID));
        if (!processes) return 0;
        int found = 0;
        if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, 0, NULL, &size, processes) == noErr) {
            pid_t self = getpid();
            for (UInt32 index = 0; index < size / sizeof(AudioObjectID) && !found; index++) {
                AudioObjectPropertyAddress pid_address = global(kAudioProcessPropertyPID);
                AudioObjectPropertyAddress running = global(kAudioProcessPropertyIsRunningOutput);
                pid_t pid = 0;
                UInt32 value = 0, pid_size = sizeof(pid), value_size = sizeof(value);
                if (AudioObjectGetPropertyData(processes[index], &pid_address, 0, NULL, &pid_size, &pid) == noErr
                    && pid != self
                    && AudioObjectGetPropertyData(processes[index], &running, 0, NULL, &value_size, &value) == noErr
                    && value)
                    found = 1;
            }
        }
        free(processes);
        return found;
    }
    return 0;
}

static OSStatus capture_input(AudioObjectID device, const AudioTimeStamp *now,
                              const AudioBufferList *input, const AudioTimeStamp *input_time,
                              AudioBufferList *output, const AudioTimeStamp *output_time,
                              void *context) {
    (void)device; (void)now; (void)input_time; (void)output; (void)output_time;
    Capture *capture = context;
    if (input->mNumberBuffers < 2) return noErr;
    const AudioBuffer *own = &input->mBuffers[0];
    const AudioBuffer *others = &input->mBuffers[1];
    UInt32 own_channels = own->mNumberChannels ? own->mNumberChannels : 1;
    UInt32 other_channels = others->mNumberChannels ? others->mNumberChannels : 1;
    size_t frames = own->mDataByteSize / sizeof(float) / own_channels;
    size_t other_frames = others->mDataByteSize / sizeof(float) / other_channels;
    if (other_frames < frames) frames = other_frames;
    size_t at = atomic_load_explicit(&capture->frames, memory_order_relaxed);
    if (frames > capture->capacity - at) frames = capture->capacity - at;
    const float *a = own->mData, *b = others->mData;
    if (!a || !b) return noErr;
    for (size_t frame = 0; frame < frames; frame++) {
        // Mono: the first and last channel together.
        capture->own[at + frame] = (a[frame * own_channels] + a[frame * own_channels + own_channels - 1]) * 0.5f;
        capture->others[at + frame] = (b[frame * other_channels] + b[frame * other_channels + other_channels - 1]) * 0.5f;
    }
    atomic_store_explicit(&capture->frames, at + frames, memory_order_release);
    return noErr;
}

// Records `seconds` of this app's own output and of every other app's output, as mono floats on
// the same clock, into `own` and `others` (each `capacity` frames). Blocks while recording.
// Needs macOS's system audio recording permission; without it both come back silent.
int32_t ambra_reroute_capture(double seconds, float *own, float *others, size_t capacity,
                              size_t *frames, double *sample_rate) {
    *frames = 0;
    *sample_rate = 0;
    if (@available(macOS 14.2, *)) {
        AudioObjectID process = own_process();
        if (process == kAudioObjectUnknown) return REROUTE_UNAVAILABLE;
        Capture capture = {own, others, capacity, 0};
        AudioObjectID own_tap = kAudioObjectUnknown, others_tap = kAudioObjectUnknown;
        AudioObjectID aggregate = kAudioObjectUnknown;
        AudioDeviceIOProcID callback = NULL;
        OSStatus status = noErr;
        @autoreleasepool {
            CATapDescription *mine = [[CATapDescription alloc] initStereoMixdownOfProcesses:@[@(process)]];
            CATapDescription *rest = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[@(process)]];
            for (CATapDescription *description in @[mine, rest]) {
                description.name = @"Ambra sync timing";
                description.privateTap = YES;
                // Only listened to: everything still plays as it did.
                description.muteBehavior = CATapUnmuted;
            }
            status = AudioHardwareCreateProcessTap(mine, &own_tap);
            if (status == noErr) status = AudioHardwareCreateProcessTap(rest, &others_tap);
            CFStringRef own_uid = NULL, others_uid = NULL;
            AudioObjectPropertyAddress uid = global(kAudioTapPropertyUID);
            UInt32 size = sizeof(CFStringRef);
            if (status == noErr) status = AudioObjectGetPropertyData(own_tap, &uid, 0, NULL, &size, &own_uid);
            size = sizeof(CFStringRef);
            if (status == noErr) status = AudioObjectGetPropertyData(others_tap, &uid, 0, NULL, &size, &others_uid);
            if (status == noErr) {
                NSDictionary *description = @{
                    @kAudioAggregateDeviceNameKey: @"Ambra sync timing",
                    @kAudioAggregateDeviceUIDKey: [NSUUID UUID].UUIDString,
                    @kAudioAggregateDeviceIsPrivateKey: @YES,
                    @kAudioAggregateDeviceIsStackedKey: @NO,
                    @kAudioAggregateDeviceTapAutoStartKey: @NO,
                    @kAudioAggregateDeviceSubDeviceListKey: @[],
                    @kAudioAggregateDeviceTapListKey: @[
                        @{@kAudioSubTapUIDKey: (__bridge NSString *)own_uid, @kAudioSubTapDriftCompensationKey: @NO},
                        @{@kAudioSubTapUIDKey: (__bridge NSString *)others_uid, @kAudioSubTapDriftCompensationKey: @NO},
                    ],
                };
                status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)description, &aggregate);
            }
            if (own_uid) CFRelease(own_uid);
            if (others_uid) CFRelease(others_uid);
        }
        if (status == noErr) {
            AudioObjectPropertyAddress rate = global(kAudioDevicePropertyNominalSampleRate);
            UInt32 size = sizeof(*sample_rate);
            status = AudioObjectGetPropertyData(aggregate, &rate, 0, NULL, &size, sample_rate);
        }
        if (status == noErr) status = AudioDeviceCreateIOProcID(aggregate, capture_input, &capture, &callback);
        if (status == noErr) status = AudioDeviceStart(aggregate, callback);
        if (status == noErr) {
            usleep((useconds_t)(seconds * 1e6));
            AudioDeviceStop(aggregate, callback);
            *frames = atomic_load_explicit(&capture.frames, memory_order_acquire);
        }
        if (callback) AudioDeviceDestroyIOProcID(aggregate, callback);
        if (aggregate != kAudioObjectUnknown) AudioHardwareDestroyAggregateDevice(aggregate);
        if (others_tap != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(others_tap);
        if (own_tap != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(own_tap);
        return status;
    }
    return REROUTE_UNAVAILABLE;
}
