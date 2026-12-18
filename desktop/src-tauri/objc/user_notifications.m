#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <dispatch/dispatch.h>
#include <stdint.h>
#include <stdlib.h>

typedef void (*AgentOSClickCallback)(const char *work_item_id, const char *host_id, const char *delegation_id);
typedef void (*AgentOSStatusCallback)(void *ctx, int32_t status, const char *error_utf8);

static AgentOSClickCallback g_click_callback = NULL;

// UNUserNotificationCenter throws an Objective-C exception when invoked from
// an unbundled executable (such as `cargo test` or raw `tauri dev` binaries).
static UNUserNotificationCenter *safe_center(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    if (!bundle || !bundle.bundleIdentifier || bundle.bundleIdentifier.length == 0) {
        return nil;
    }
    if (![bundle.bundleURL.pathExtension isEqualToString:@"app"]) {
        return nil;
    }
    return [UNUserNotificationCenter currentNotificationCenter];
}

@interface AgentOSNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
+ (instancetype)shared;
@end

@implementation AgentOSNotificationDelegate

+ (instancetype)shared {
    static AgentOSNotificationDelegate *instance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        instance = [[AgentOSNotificationDelegate alloc] init];
    });
    return instance;
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    // Cockpit JS suppresses notifications when the user is already focused on that session.
    // Anything delivered here should be presented even if another session is currently open.
    UNNotificationPresentationOptions options = UNNotificationPresentationOptionSound | UNNotificationPresentationOptionList;
    if (@available(macOS 11.0, *)) {
        options |= UNNotificationPresentationOptionBanner;
    } else {
        options |= UNNotificationPresentationOptionAlert;
    }
    completionHandler(options);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    NSDictionary *userInfo = response.notification.request.content.userInfo;
    id workItemId = userInfo[@"workItemId"];
    if ([workItemId isKindOfClass:[NSString class]] && g_click_callback != NULL) {
        const char *utf8 = [(NSString *)workItemId UTF8String];
        if (utf8 != NULL) {
            id hostIdObj = userInfo[@"hostId"];
            const char *hostUtf8 = ([hostIdObj isKindOfClass:[NSString class]] && [(NSString *)hostIdObj length] > 0)
                ? [(NSString *)hostIdObj UTF8String]
                : NULL;
            id delegationIdObj = userInfo[@"delegationId"];
            const char *delegationUtf8 = ([delegationIdObj isKindOfClass:[NSString class]] && [(NSString *)delegationIdObj length] > 0)
                ? [(NSString *)delegationIdObj UTF8String]
                : NULL;
            g_click_callback(utf8, hostUtf8, delegationUtf8);
        }
    }
    completionHandler();
}

@end

static NSString *utf8_or_empty(const char *ptr) {
    if (ptr == NULL) return @"";
    NSString *str = [NSString stringWithUTF8String:ptr];
    return str ?: @"";
}

void agent_os_un_init(AgentOSClickCallback click_callback) {
    g_click_callback = click_callback;
    UNUserNotificationCenter *center = safe_center();
    if (!center) return;
    center.delegate = [AgentOSNotificationDelegate shared];
}

// Status codes: 0 = prompt (not determined), 1 = granted, 2 = denied, -2 = unavailable
void agent_os_un_permission_state(void *ctx, AgentOSStatusCallback callback) {
    UNUserNotificationCenter *center = safe_center();
    if (!center) {
        callback(ctx, -2, NULL);
        return;
    }
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        int32_t code = 0;
        switch (settings.authorizationStatus) {
            case UNAuthorizationStatusAuthorized:
            case UNAuthorizationStatusProvisional:
                code = 1;
                break;
            case UNAuthorizationStatusDenied:
                code = 2;
                break;
            case UNAuthorizationStatusNotDetermined:
            default:
                code = 0;
                break;
        }
        callback(ctx, code, NULL);
    }];
}

void agent_os_un_request_permission(void *ctx, AgentOSStatusCallback callback) {
    UNUserNotificationCenter *center = safe_center();
    if (!center) {
        callback(ctx, -2, NULL);
        return;
    }
    UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
    [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable error) {
        if (error != nil) {
            callback(ctx, -1, error.localizedDescription.UTF8String);
            return;
        }
        callback(ctx, granted ? 1 : 2, NULL);
    }];
}

void agent_os_un_send(
    const char *identifier,
    const char *title,
    const char *body,
    const char *group,
    const char *work_item_id,
    const char *host_id,
    const char *delegation_id,
    void *ctx,
    AgentOSStatusCallback callback
) {
    UNUserNotificationCenter *center = safe_center();
    if (!center) {
        callback(ctx, -2, NULL);
        return;
    }
    NSString *ident = utf8_or_empty(identifier);
    if (ident.length == 0) {
        ident = [[NSUUID UUID] UUIDString];
    }
    UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
    content.title = utf8_or_empty(title);
    content.body = utf8_or_empty(body);
    content.sound = [UNNotificationSound defaultSound];
    NSString *thread = utf8_or_empty(group);
    if (thread.length > 0) {
        content.threadIdentifier = thread;
    }
    NSString *taskId = utf8_or_empty(work_item_id);
    if (taskId.length > 0) {
        NSMutableDictionary *info = [NSMutableDictionary dictionaryWithDictionary:@{
            @"workItemId": taskId,
            @"key": ident,
        }];
        NSString *hostStr = utf8_or_empty(host_id);
        if (hostStr.length > 0) {
            info[@"hostId"] = hostStr;
        }
        NSString *delegationStr = utf8_or_empty(delegation_id);
        if (delegationStr.length > 0) {
            info[@"delegationId"] = delegationStr;
        }
        content.userInfo = info;
    }
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:ident content:content trigger:nil];
    [center addNotificationRequest:request withCompletionHandler:^(NSError * _Nullable error) {
        if (error != nil) {
            callback(ctx, -1, error.localizedDescription.UTF8String);
            return;
        }
        callback(ctx, 1, NULL);
    }];
}
