window.startCheckout = function(priceId) {
  console.log('🚀 Starting checkout with priceId:', priceId);
  
  const authToken = localStorage.getItem('authToken');
  const headers = {'Content-Type': 'application/json'};
  
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }
  
  // Get user email from localStorage (currentUser) or window variable
  let customerEmail = window.loggedInEmail || '';
  if (!customerEmail) {
    const currentUser = localStorage.getItem('currentUser');
    if (currentUser) {
      try {
        const userData = JSON.parse(currentUser);
        customerEmail = userData.email || '';
      } catch (e) {
        console.warn('Failed to parse currentUser:', e);
      }
    }
  }
  
  console.log('📧 Customer email:', customerEmail);
  
  fetch('/api/paddle/start', {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({ priceId })
  })
    .then(res => res.json())
    .then(data => {
      console.log('📦 API response:', data);
      if (data.redirect) {
        console.log('🔄 Redirecting to:', data.redirect);
        location.href = data.redirect;
      } else if (data.proceed) {
        console.log('✅ Opening Paddle checkout...');
        console.log('🔍 Customer email:', customerEmail);
        console.log('🔍 Response data:', data);
        
        try {
          const checkoutOptions = {
            items: [{ price_id: priceId }]
          };
          
          // Build customer object
          if (customerEmail) {
            checkoutOptions.customer = { email: customerEmail };
            console.log('✅ Adding customer email to checkout');
            
            // Add existing customer ID if available (prevents duplicate customers)
            if (data.customerId) {
              checkoutOptions.customer.id = data.customerId;
              console.log('✅ Using existing Paddle customer ID:', data.customerId);
            }
          }
          
          // Add custom_data for webhook linking
          if (data.userId && data.tier) {
            checkoutOptions.customData = {
              userId: data.userId,
              tier: data.tier
            };
            console.log('✅ Adding custom_data:', checkoutOptions.customData);
          }
          
          Paddle.Checkout.open(checkoutOptions);
        } catch (error) {
          console.error('❌ Paddle.Checkout.open failed:', error);
          console.error('❌ Error details:', error.message, error.stack);
          alert('Failed to open payment window: ' + error.message);
        }
      } else {
        console.error('❌ Unexpected API response:', data);
        alert('Failed to start checkout. Please try again.');
      }
    })
    .catch(error => {
      console.error('❌ Checkout failed:', error);
      alert('Failed to start checkout. Please try again.');
    });
};

// Paddle already loaded via <script>
if (typeof Paddle !== 'undefined' && window.PADDLE_CLIENT_TOKEN) {
  Paddle.Initialize({
    token: window.PADDLE_CLIENT_TOKEN,
    eventCallback: (event) => {
      if (event.name === 'checkout.completed') {
        fetch('/api/paddle/status').then(() => location.reload());
      }
    }
  });
  console.log('✅ Paddle initialized successfully');
} else {
  console.error('❌ Paddle initialization failed:', {
    paddleLoaded: typeof Paddle !== 'undefined',
    tokenAvailable: !!window.PADDLE_CLIENT_TOKEN
  });
}
