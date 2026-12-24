package com.ren036.kaibao;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(KaibaoFiles.class);
        super.onCreate(savedInstanceState);
    }
}
