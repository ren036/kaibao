#import "KBVideo.h"
#import <SJVideoPlayer/SJVideoPlayer.h>
#import <SJBaseVideoPlayer/SJRotationManager.h>

UIInterfaceOrientationMask KBVideoOrientations(UIWindow *window) {
    return [SJRotationManager supportedInterfaceOrientationsForWindow:window];
}

@interface KBVideoController : UIViewController <UITableViewDataSource, UITableViewDelegate>
@property (nonatomic, strong) SJVideoPlayer *player;
@property (nonatomic, copy) NSArray<NSDictionary *> *items;
@property (nonatomic, strong) NSMutableArray<NSNumber *> *positions;
@property (nonatomic) NSInteger index;
@property (nonatomic) BOOL autoplay;
@property (nonatomic) NSTimeInterval lastSaved;
@property (nonatomic, copy) void (^progress)(NSDictionary *);
@property (nonatomic, copy) void (^closed)(void);
@property (nonatomic, weak) UINavigationController *playlist;
@end

UIViewController *KBMakeVideoController(NSArray<NSDictionary<NSString *, id> *> *items,
                                        NSInteger index, BOOL autoplay,
                                        void (^progress)(NSDictionary<NSString *, id> *),
                                        void (^closed)(void)) {
    KBVideoController *controller = [KBVideoController new];
    controller.items = items;
    controller.index = index;
    controller.autoplay = autoplay;
    controller.progress = progress;
    controller.closed = closed;
    controller.modalPresentationStyle = UIModalPresentationFullScreen;
    return controller;
}

@implementation KBVideoController

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;
    self.positions = [NSMutableArray arrayWithCapacity:self.items.count];
    for (NSDictionary *item in self.items) [self.positions addObject:item[@"start"]];

    self.player = [SJVideoPlayer player];
    self.player.gestureController.supportedGestureTypes = SJPlayerGestureTypeMask_All;
    self.player.view.frame = self.view.bounds;
    self.player.view.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [self.view addSubview:self.player.view];
    SJEdgeControlLayer *edge = self.player.defaultEdgeControlLayer;
    edge.hiddenBackButtonWhenOrientationIsPortrait = NO;
    edge.hiddenTitleItemWhenOrientationIsPortrait = NO;
    edge.disabledPromptingWhenNetworkStatusChanges = YES;
    edge.automaticallyPerformRotationOrFitOnScreen = NO;
    edge.automaticallyShowsPictureInPictureItem = NO;
    if (self.items.count > 1) {
        NSAttributedString *text = [[NSAttributedString alloc] initWithString:@"选集"
            attributes:@{NSForegroundColorAttributeName: UIColor.whiteColor,
                         NSFontAttributeName: [UIFont boldSystemFontOfSize:16]}];
        SJEdgeControlButtonItem *button = [[SJEdgeControlButtonItem alloc]
            initWithTitle:text target:self action:@selector(showPlaylist:) tag:91001];
        button.insets = SJEdgeInsetsMake(10, 12);
        [edge.topAdapter addItem:button];
        [edge.topAdapter reload];
    }
    __weak typeof(self) weakSelf = self;
    self.player.playbackObserver.currentTimeDidChangeExeBlock = ^(SJBaseVideoPlayer *player) {
        if (fabs(player.currentTime - weakSelf.lastSaved) >= 5) [weakSelf save:NO];
    };
    self.player.playbackObserver.playbackDidFinishExeBlock = ^(SJBaseVideoPlayer *player) {
        KBVideoController *owner = weakSelf;
        if (!owner || !owner.closed) return;
        [owner save:YES];
        if (owner.autoplay && owner.index + 1 < owner.items.count) [owner play:owner.index + 1];
    };
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(background:)
        name:UIApplicationDidEnterBackgroundNotification object:nil];
    [self play:self.index];
}

- (void)play:(NSInteger)index {
    self.index = index;
    NSDictionary *entry = self.items[index];
    self.lastSaved = self.positions[index].doubleValue;
    SJVideoPlayerURLAsset *asset = [[SJVideoPlayerURLAsset alloc]
        initWithURL:entry[@"url"] startPosition:self.lastSaved];
    asset.title = entry[@"title"];
    self.player.URLAsset = asset;
}

- (void)save:(BOOL)ended {
    if (!self.progress) return;
    NSTimeInterval duration = self.player.duration;
    NSTimeInterval time = ended ? 0 : self.player.currentTime;
    if (!isfinite(duration) || !isfinite(time)) return;
    if (duration > 0) {
        self.lastSaved = time;
        self.positions[self.index] = @(duration - time <= MIN(5, duration * .05) ? 0 : time);
    }
    self.progress(@{@"index": @(self.index), @"time": @(time),
                    @"duration": @(duration), @"autoplay": @(self.autoplay)});
}

- (void)background:(NSNotification *)note {
    [self save:NO];
    [self.player pause];
}

- (void)showPlaylist:(SJEdgeControlButtonItem *)sender {
    if (self.playlist || self.player.isRotating) return;
    UITableViewController *list = [[UITableViewController alloc] initWithStyle:UITableViewStyleInsetGrouped];
    list.title = @"同目录视频";
    list.tableView.dataSource = self;
    list.tableView.delegate = self;
    list.navigationItem.rightBarButtonItem = [[UIBarButtonItem alloc]
        initWithBarButtonSystemItem:UIBarButtonSystemItemDone target:self action:@selector(closePlaylist)];
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:list];
    nav.modalPresentationStyle = UIModalPresentationPageSheet;
    self.playlist = nav;
    // In landscape SJ hosts the controls in a separate foreground window.
    // Present through its controller so SJ can coordinate returning to portrait.
    UIViewController *host = self.player.isFullscreen
        ? self.player.presentView.window.rootViewController : self;
    if ([host isKindOfClass:UINavigationController.class]) host = ((UINavigationController *)host).topViewController;
    [host presentViewController:nav animated:YES completion:^{
        [list.tableView scrollToRowAtIndexPath:[NSIndexPath indexPathForRow:self.index inSection:1]
                              atScrollPosition:UITableViewScrollPositionMiddle animated:NO];
    }];
}

- (void)closePlaylist { [self.playlist dismissViewControllerAnimated:YES completion:nil]; }
- (void)toggleAutoplay:(UISwitch *)sender {
    self.autoplay = sender.on;
    [self save:NO];
}

- (NSInteger)numberOfSectionsInTableView:(UITableView *)tableView { return 2; }
- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section {
    return section == 0 ? 1 : self.items.count;
}
- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)path {
    if (path.section == 0) {
        UITableViewCell *cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:nil];
        cell.textLabel.text = @"自动连播";
        cell.selectionStyle = UITableViewCellSelectionStyleNone;
        UISwitch *toggle = [UISwitch new];
        toggle.on = self.autoplay;
        [toggle addTarget:self action:@selector(toggleAutoplay:) forControlEvents:UIControlEventValueChanged];
        cell.accessoryView = toggle;
        return cell;
    }
    UITableViewCell *cell = [tableView dequeueReusableCellWithIdentifier:@"video"];
    if (!cell) cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"video"];
    cell.textLabel.text = self.items[path.row][@"title"];
    cell.textLabel.lineBreakMode = NSLineBreakByTruncatingMiddle;
    cell.accessoryType = path.row == self.index ? UITableViewCellAccessoryCheckmark : UITableViewCellAccessoryNone;
    return cell;
}
- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)path {
    if (path.section == 0) return;
    [self save:NO];
    [self.playlist dismissViewControllerAnimated:YES completion:^{ [self play:path.row]; }];
}

// SJ manages landscape in its own window. Keep the presenting screen upright.
- (UIInterfaceOrientationMask)supportedInterfaceOrientations { return UIInterfaceOrientationMaskPortrait; }
- (BOOL)prefersStatusBarHidden { return [self.player vc_prefersStatusBarHidden]; }
- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    [self.player vc_viewDidAppear];
}
- (void)viewWillDisappear:(BOOL)animated {
    [super viewWillDisappear:animated];
    [self.player vc_viewWillDisappear];
    [self save:NO];
    if (self.isBeingDismissed) {
        self.progress = nil;
        [self.player stop];
    }
}
- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
    [self.player vc_viewDidDisappear];
    if (!self.progress && self.closed) {
        self.closed();
        self.closed = nil;
    }
}
@end
