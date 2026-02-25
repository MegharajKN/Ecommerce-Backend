const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const nodemailer = require("nodemailer");
require("dotenv").config();
const  Razorpay=require('razorpay');
const crypto = require("crypto");
const app = express();
app.use(cors({
  origin: "*", // for development
}));

app.use(express.json());

// ----------------- DB CONNECT -----------------
mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log("MongoDB Connected"))
  .catch(err => console.error(err));

// ----------------- MODELS -----------------
const userSchema = new mongoose.Schema({
  name: String,
  email: { type: String, unique: true },
  otp: String,
  otpExpiry: Date,
  addresses:[{
      fullName: String,
      address: String,
      city: String,
      state: String,
      phoneNumber: String,
      zipCode: String,
      country: String
  }],
  selectedAddress:{
    fullName: String,
      address: String,
      city: String,
      state: String,
      phoneNumber: String,
      zipCode: String,
      country: String
  },
  cart: [
    {
      productId: Number,
      title: String,
      price: Number,
      quantity: Number,
      img: String
    }
  ]
});

const orderSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true
  },
  items: [],
  shippingAddress: {},
  totalAmount: Number,
  payment: {
    razorpay_order_id: String,
    razorpay_payment_id: String,
    razorpay_signature: String,
    method: String,
    status: { type: String, default: "PAID" }
  },
  status: { type: String, default: "PLACED" },
  createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model("User", userSchema);
const Order = mongoose.model("Order", orderSchema);

// ----------------- EMAIL (OTP) -----------------
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS // App Password
  }
});

const sendOtpEmail = (to, otp) => {
  return transporter.sendMail({
    from: `"NOVA CART" <${process.env.EMAIL_USER}>`,
    to,
    subject: "Your OTP",
    html: `<h2>Your OTP: ${otp}</h2>`
  });
};

// ----------------- AUTH -----------------

// GET ALL ORDERS OF A USER
app.get("/api/orders/user/:userId", async (req, res) => {
  try {
    const orders = await Order.find({ userId: req.params.userId })
      .sort({ createdAt: -1 });

    res.json({ success: true, orders });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false });
  }
});


app.post("/api/register", async (req, res) => {
  const { name, email } = req.body;

  const exists = await User.findOne({ email });
  if (exists) {
    return res.json({ success: false, message: "Email already registered" });
  }

  await new User({ name, email }).save();
  res.json({ success: true });
});

app.post("/api/send-otp", async (req, res) => {
  const { email } = req.body;
  const user = await User.findOne({ email });

  if (!user) {
    return res.json({ success: false, message: "Email not registered" });
  }

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  user.otp = otp;
  user.otpExpiry = Date.now() + 5 * 60 * 1000;
  await user.save();

  await sendOtpEmail(email, otp);
  res.json({ success: true });
});

app.post("/api/verify-otp", async (req, res) => {
  const { email, otp } = req.body;
  const user = await User.findOne({ email });

  if (!user || user.otp !== otp || user.otpExpiry < Date.now()) {
    return res.json({ success: false });
  }

  user.otp = null;
  user.otpExpiry = null;
  await user.save();

  res.json({
    success: true,
    user: { id: user._id, email: user.email }
  });
});

// ----------------- CART -----------------



app.get("/api/cart/:userId", async (req, res) => {
  const user = await User.findById(req.params.userId);
  res.json(user?.cart || []);
});

app.post("/api/cart/add", async (req, res) => {
  try {
    const { userId, productId, title, price, quantity, img } = req.body;

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    if (!user.cart) user.cart = [];

    const existing = user.cart.find(
      item => item.productId === productId
    );

    if (existing) {
      existing.quantity += Number(quantity) || 1;
    } else {
      user.cart.push({
        productId,
        title,
        price: Number(price),
        quantity: Number(quantity) || 1,
        img,
      });
    }

    await user.save();
    res.json(user.cart);
  } catch (err) {
    console.error("ADD CART ERROR:", err);
    res.status(500).json({ message: "Add to cart failed" });
  }
});



app.post("/api/payment/verify", async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      userId,
      items,
      orderType
    } = req.body;

    // ✅ validate items FIRST
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No items found"
      });
    }

    // ✅ fetch user FIRST
    const user = await User.findById(userId);
    if (!user || !user.selectedAddress) {
      return res.status(400).json({
        success: false,
        message: "No address selected"
      });
    }

    // ✅ verify Razorpay signature
    const body = razorpay_order_id + "|" + razorpay_payment_id;
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({ success: false });
    }

    // ✅ calculate total
    const total = items.reduce(
      (sum, i) => sum + i.price * i.quantity,
      0
    );

    // ✅ create order
    const order = await Order.create({
      userId,
      items,
      shippingAddress: user.selectedAddress,
      totalAmount: total,
      payment: {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        method: "ONLINE",
        status: "PAID"
      }
    });

    // ✅ clear cart ONLY for cart checkout
    if (orderType === "cart") {
      user.cart = [];
      await user.save();
    }

    res.json({ success: true, orderId: order._id });

  } catch (error) {
    console.error("VERIFY ERROR:", error);
    res.status(500).json({ success: false });
  }
});




app.put("/api/cart/update", async (req, res) => {
  const { userId, productId, qty } = req.body;
  const user = await User.findById(userId);

  const item = user.cart.find(i => i.productId === productId);
  if (item) {
    item.quantity = qty;
  }

  await user.save();
  res.json(user.cart);
});

app.delete("/api/cart/:userId/:productId", async (req, res) => {
  const { userId, productId } = req.params;
  const user = await User.findById(userId);

  user.cart = user.cart.filter(i => i.productId !== Number(productId));
  await user.save();
  res.json(user.cart);
});

// ----------------- CHECKOUT -----------------
app.post("/api/order", async (req, res) => {
  const {
    userId,
    addressIndex
  } = req.body;
  try{
        const user = await User.findById(userId);
        if (!user || user.cart.length === 0) {
          return res.json({ success: false, message: "Cart empty" });
        }
        const selectedAddress=user.addresses[addressIndex];
        const total = user.cart.reduce(
          (sum, i) => sum + i.price * i.quantity,
          0
        );

        const order = await Order.create({
          userId,
          items: user.cart,
          shippingAddress: selectedAddress,
          totalAmount: total
        });
        res.json({ success: true, orderId: order._id });
      }
      catch(error){
        res.status(500).json({ success: false, message: "Order failed" });
      }


});
app.post("/api/order/cod", async (req, res) => {
  const { userId, items, orderType } = req.body;

  const total = items.reduce(
    (sum, i) => sum + i.price * i.quantity,
    0
  );

  const user = await User.findById(userId);

  const order = await Order.create({
    userId,
    items,
    shippingAddress: user.selectedAddress,
    totalAmount: total,
    payment: {
      method: "COD",
      status: "PENDING"
    }
  });

  if (orderType === "cart") {
    user.cart = [];
    await user.save();
  }

  res.json({ success: true, orderId: order._id });
});




app.post('/api/addresses', async (req, res) => {
  const {
    userId,
    fullName,
    address,
    city,
    state,
    phoneNumber,
    zipCode,
    country
  } = req.body;

  try {
    const user = await User.findById(userId);

    if (!user) {
      return res.json({ success: false, message: "User not found" });
    }

    user.addresses.push({
      fullName,
      address,
      city,
      state,
      phoneNumber,
      zipCode,
      country
    });

    await user.save();

    res.json({
      success: true,
      addresses: user.addresses
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Failed to save address" });
  }
});


app.get('/api/addresses/:userId',async (req,res)=>{
  
  try{
    const user=await User.findById(req.params.userId);
      if (!user) {
            return res.json({ success: false, addresses: [] });
      }
      res.json({
        success:true,
        addresses:user.addresses||[]
      })

  }
  catch(error){
    res.status(500).json({success:false,addresses:[]});
  }

});

app.put('/api/addresses/:userId/:index', async (req, res) => {
  const { userId, index } = req.params;

  const user = await User.findById(userId);
  if (!user) return res.status(404).json({ success: false });

  user.addresses[index] = req.body;
  await user.save();

  res.json({ success: true });
});


app.post('/api/select',async (req,res)=>{
  const{addressIndex,userId}=req.body;
  try{
    const user =await User.findById(userId);
     if (!user || !user.addresses[addressIndex]) {
      return res.json({ success: false, message: "Invalid address" });
    }
    user.selectedAddress=user.addresses[addressIndex];
    await user.save();
    res.json({ success: true, selectedAddress: user.addresses });
  
  }
  catch(error){
  console.log(error);
  res.status(500).json({ success: false });
  }
     
})

const razorpay=new Razorpay({
  key_id:process.env.RAZORPAY_KEY_ID,
  key_secret:process.env.RAZORPAY_KEY_SECRET
})

app.post('/api/payment/create-order',async (req,res)=>{
  try{
    const {amount}=req.body;
    const order=await razorpay.orders.create({
    amount: amount * 100, // ₹ to paise
      currency: "INR",
      receipt: "receipt_" + Date.now(),
      payment_capture: 1,
  })
      res.json({
        success:true,
        order
  })
  }
  catch(error){
    console.log(error);
    res.status(500).json({success:false})
  }
})

app.delete('/api/addresses/:userId/:index', async (req, res) => {
  const { userId, index } = req.params;

  try {
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      });
    }

    if (!user.addresses[index]) {
      return res.status(400).json({
        success: false,
        message: "Address not found"
      });
    }

    // Remove address
    user.addresses.splice(index, 1);

    // If deleted address was selectedAddress, clear it
    if (
      user.selectedAddress &&
      JSON.stringify(user.selectedAddress) ===
      JSON.stringify(user.addresses[index])
    ) {
      user.selectedAddress = null;
    }

    await user.save();

    res.json({
      success: true,
      addresses: user.addresses
    });
  } catch (error) {
    console.error("Delete address error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete address"
    });
  }
});

// GET SINGLE ORDER BY ID
app.get("/api/order/:orderId", async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId)
      .populate("userId", "name email");

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found"
      });
    }

    res.json({
      success: true,
      order
    });
  } catch (error) {
    console.error("FETCH ORDER ERROR:", error);
    res.status(500).json({ success: false });
  }
});





// ----------------- START -----------------
app.listen(5000, () => console.log("Server running on 5000"));
