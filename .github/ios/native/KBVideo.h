#pragma once
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN
UIInterfaceOrientationMask KBVideoOrientations(UIWindow * _Nullable window);
UIViewController *KBMakeVideoController(NSArray<NSDictionary<NSString *, id> *> *items,
                                        NSInteger index, BOOL autoplay,
                                        void (^progress)(NSDictionary<NSString *, id> *event),
                                        void (^closed)(void));
NS_ASSUME_NONNULL_END
